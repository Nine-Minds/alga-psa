/**
 * Financial Management Service
 * Comprehensive service layer for financial operations including:
 * - Payment processing and tracking
 * - Credit management and application
 * - Financial adjustments and corrections
 * - Account balance calculations and aging reports
 * - Tax management and calculations
 * - Financial reporting and analytics
 * - Payment method management
 * - Transaction history and auditing
 * - Bulk financial operations
 *
 * Financial analytics intentionally stay on invoice / transaction document
 * dates for financial-operational questions; coverage-based metrics belong in recurring readers
 * that are explicitly service-period aware.
 */

import type { Knex } from 'knex';
import {
  assertNotLinkedRefundNote,
  isLinkedAdjustmentTransaction,
  LINKED_RESTORATION_MESSAGE,
  LINKED_TRANSACTION_MESSAGE,
  restoresLinkedCreditApplication,
} from '@alga-psa/billing/lib/algapayLinkedRecords';
import { hasApiContextPermission } from '../middleware/apiContextPermission';
import { BaseService, ServiceContext, ListResult, tenantDb } from '@alga-psa/db';
import { resolveReportClientScope } from '@alga-psa/reporting/lib/reports/clientScope';
import { findReport, reportScopeResources } from '@alga-psa/reporting/catalog/reportCatalog';
import { localDateForInstant, resolveEffectiveTimeZone, withTransaction } from '@alga-psa/db';
import { buildArAgingSections, emptyArAgingBucketTotals } from '@alga-psa/shared/billingClients/arAgingReport';
import { ListOptions } from '../controllers/types';
import {
  clearDefaultPaymentMethod,
  resolvePaymentBillingProfileId,
} from '@alga-psa/shared/billingClients/billingProfilePayments';
import { invoiceTermSnapshot } from '@alga-psa/shared/billingClients/invoiceTermSnapshot';
import { resolveInvoiceDates } from '@alga-psa/billing/lib/billing/invoiceDueDate';
import {
  whereInvoiceIsFinalized,
  whereInvoiceIsReceivable,
  whereInvoiceIsUnpaid,
  whereSettledPayment,
} from '@alga-psa/shared/billingClients/billingProfileAr';
import { auditLog } from '../../logging/auditLog';
import { InvoiceService } from './InvoiceService';

import { TaxService, normalizeTaxCapAmount } from '@alga-psa/billing/services/taxService';
import { assertPsaOnlyTenantAccess, ProductAccessError } from '@shared/services/productAccessGuard';
import { v4 as uuidv4 } from 'uuid';
import { SharedNumberingService } from '@shared/services/numberingService';
import { applyCreditToInvoiceInternal } from '@alga-psa/billing/services/creditApplicationService';
import { findCreditTargetInvoice, getAvailableCredit, restrictRefundCreditEligibility } from '@alga-psa/billing/lib/creditBalance';
import { isAlgaPayDelegationBlockedError } from '@alga-psa/billing/services/algapay/delegationMutationGuard';
import { finalizeInvoiceWithKnex } from '@alga-psa/billing/actions/invoiceModification';
import { voidInvoice } from '@alga-psa/billing/actions/voidInvoiceActions';
import {
  BadRequestError,
  ConflictError,
  ForbiddenError,
  NotFoundError,
  UnauthorizedError,
} from '../middleware/apiMiddleware';

/** Transaction types that record a payment or a credit application against their invoice. */
const INVOICE_SETTLEMENT_TYPES = new Set(['payment', 'partial_payment', 'credit_application']);
const AR_AGING_SCOPE_RESOURCES = reportScopeResources(findReport('ar-aging')!);

function throwTaxCalculationApiError(error: unknown): never {
  if (!(error instanceof Error)) {
    throw error;
  }

  if (/^Client .+ not found in tenant .+$/.test(error.message)) {
    throw new NotFoundError('Client not found');
  }

  if (/^No active tax rate\(s\) found for region .+ on date .+$/.test(error.message)) {
    throw new NotFoundError(error.message);
  }

  throw error;
}

// Import types from schemas and interfaces
import {
  // Transaction types
  CreateTransactionRequest,
  UpdateTransactionRequest,
  TransactionResponse,
  TransactionListQuery,
  
  // Credit types
  CreateCreditTrackingRequest,
  UpdateCreditTrackingRequest,
  CreditTrackingResponse,
  CreditListQuery,
  ApplyCreditToInvoiceRequest,
  CreatePrepaymentInvoiceRequest,
  TransferCreditRequest,
  
  // Invoice types
  CreateInvoiceRequest,
  UpdateInvoiceRequest,
  InvoiceResponse,
  InvoiceListQuery,
  
  // Payment method types
  CreatePaymentMethodRequest,
  UpdatePaymentMethodRequest,
  PaymentMethodResponse,
  PaymentMethodListQuery,
  
  // Contract Line types
  CreateContractLineRequest,
  UpdateContractLineRequest,
  ContractLineResponse,
  
  // Tax types
  CreateTaxRateRequest,
  UpdateTaxRateRequest,
  TaxRateResponse,
  TaxRateListQuery,
  taxRateResponseSchema,
  
  // Reporting types
  AccountBalanceReport,
  AgingReport,
  FinancialAnalyticsQuery,
  
  // Bulk operation types
  BulkInvoiceOperation,
  BulkTransactionOperation,
  BulkCreditOperation,
  BulkOperationResult,
  
  // Validation types
  CreditValidationResult,
  BillingCalculationResult,
  
  // Enums
  TransactionType,
  InvoiceStatus
} from '../schemas/financialSchemas';

import {
  ITransaction,
  ICreditTracking,
  PaymentMethod,
  IContractLine,
  ITaxRate,
  IDefaultBillingSettings,
  IClientContractLineSettings
} from '../../../interfaces/billing.interfaces';

import { BillingEngine as BillingEngineClass } from '@alga-psa/billing/services';
import { listPaymentTerms } from '@alga-psa/shared/billingClients/tenantPaymentTerms';

/**
 * HATEOAS Link interface for API discoverability
 */
interface HATEOASLink {
  rel: string;
  href: string;
  method: string;
  description?: string;
}

/**
 * Enhanced response interface with HATEOAS links
 */
interface FinancialResponse<T> {
  data: T;
  links?: HATEOASLink[];
}

/**
 * Financial analytics aggregation result
 */
interface FinancialAnalytics {
  revenue: {
    period: string;
    total_revenue: number;
    recurring_revenue: number;
    one_time_revenue: number;
    credit_applied: number;
    net_revenue: number;
    invoice_count: number;
    average_invoice_value: number;
  }[];
  credits: {
    period: string;
    credits_issued: number;
    credits_applied: number;
    credits_expired: number;
    credit_balance: number;
    utilization_rate: number;
    average_credit_age: number;
  }[];
}

/**
 * Comprehensive Financial Management Service
 */
/**
 * Supported bulk invoice commands. Exhaustive over the schema enum
 * (Record<...> fails to compile if an operation is added to
 * bulkInvoiceOperationSchema without an entry). Each command delegates to the
 * canonical engine and names the permission the dispatcher checks before the
 * batch and at each item boundary. `cancel` requires bulk void authority;
 * InvoiceService.voidInvoice also enforces invoice:void and
 * accounting_integrations:remote_mutate. Bulk send
 * remains unavailable until canonical recipient delivery is implemented.
 */
interface BulkInvoiceCommand {
  permission: string;
  outcome: 'finalized' | 'voided';
  run: (
    invoices: InvoiceService,
    invoiceId: string,
    parameters: Record<string, any>,
    context: ServiceContext
  ) => Promise<any>;
}

const BULK_INVOICE_COMMANDS: Record<BulkInvoiceOperation['operation'], BulkInvoiceCommand> = {
  finalize: {
    permission: 'finalize',
    outcome: 'finalized',
    run: (invoices, invoice_id, _parameters, context) =>
      invoices.finalizeInvoice({ invoice_id } as any, context),
  },
  cancel: {
    permission: 'void',
    outcome: 'voided',
    run: (invoices, invoiceId, parameters, context) =>
      invoices.voidInvoice(
        invoiceId,
        context,
        typeof parameters.reason === 'string' ? { reason: parameters.reason } : {}
      ),
  },
};

export class FinancialService extends BaseService<ITransaction> {
  private taxService: TaxService;

  constructor() {
    super({
      tableName: 'transactions',
      primaryKey: 'transaction_id',
      tenantColumn: 'tenant',
      searchableFields: ['description', 'reference_number'],
      defaultSort: 'created_at',
      defaultOrder: 'desc'
    });
    
    this.taxService = new TaxService();
  }

  /**
   * Generate HATEOAS links for financial resources
   */
  private generateHATEOASLinks(
    resourceType: string,
    resourceId: string,
    context: ServiceContext
  ): HATEOASLink[] {
    const baseUrl = `/api/v1/financial`;
    
    const links: HATEOASLink[] = [
      {
        rel: 'self',
        href: `${baseUrl}/${resourceType}/${resourceId}`,
        method: 'GET',
        description: `Get ${resourceType} details`
      }
    ];

    // Add resource-specific links
    switch (resourceType) {
      case 'transactions':
        links.push(
          {
            rel: 'update',
            href: `${baseUrl}/transactions/${resourceId}`,
            method: 'PUT',
            description: 'Update transaction'
          },
          {
            rel: 'related',
            href: `${baseUrl}/transactions/${resourceId}/related`,
            method: 'GET',
            description: 'Get related transactions'
          }
        );
        break;
      
      case 'credits':
        links.push(
          {
            rel: 'apply',
            href: `${baseUrl}/credits/${resourceId}/apply`,
            method: 'POST',
            description: 'Apply credit to invoice'
          },
          {
            rel: 'transfer',
            href: `${baseUrl}/credits/${resourceId}/transfer`,
            method: 'POST',
            description: 'Transfer credit to another client'
          },
          {
            rel: 'expire',
            href: `${baseUrl}/credits/${resourceId}/expire`,
            method: 'POST',
            description: 'Manually expire credit'
          }
        );
        break;
      
      case 'invoices':
        links.push(
          {
            rel: 'finalize',
            href: `${baseUrl}/invoices/${resourceId}/finalize`,
            method: 'POST',
            description: 'Finalize invoice'
          },
          {
            rel: 'apply-credit',
            href: `${baseUrl}/invoices/${resourceId}/apply-credit`,
            method: 'POST',
            description: 'Apply credit to invoice'
          },
          {
            rel: 'items',
            href: `${baseUrl}/invoices/${resourceId}/items`,
            method: 'GET',
            description: 'Get invoice items'
          }
        );
        break;
    }

    return links;
  }

  /**
   * Validate user permissions for financial operations
   */
  private async validatePermissions(
    operation: string,
    resource: string,
    context: ServiceContext
  ): Promise<void> {
    if (!context.user) {
      throw new UnauthorizedError('Authentication required');
    }

    if (!await hasApiContextPermission(context, resource, operation)) {
      throw new ForbiddenError(`Permission denied: Cannot ${operation} ${resource}`);
    }
  }

  /** List the tax resource, with API financial permission checked by the controller. */
  async listTaxRates(query: TaxRateListQuery, context: ServiceContext): Promise<ListResult<TaxRateResponse>> {
    await this.validatePermissions('read', 'billing', context);
    try {
      // LEVERAGE: friction tenant-only-product-guard — a REST context is never a seat principal (its key is refused at validation), so this stays tenant-only; passing the principal would make the guard uniform.
      await assertPsaOnlyTenantAccess(context.tenant, 'billing_actions');
    } catch (error) {
      if (error instanceof ProductAccessError) throw new ForbiddenError('Billing tax rates are not available for this tenant.');
      throw error;
    }
    const { knex } = await this.getKnex();
    const { page = 1, limit = 25, sort = 'created_at', order = 'desc' } = query;
    const rates = tenantDb(knex, context.tenant).table('tax_rates');
    if (query.region_code !== undefined) rates.where('region_code', query.region_code);
    if (query.is_active !== undefined) rates.where('is_active', query.is_active);
    if (query.effective_date !== undefined) {
      rates.where('start_date', '<=', query.effective_date)
        .where(builder => builder.whereNull('end_date').orWhere('end_date', '>', query.effective_date!));
    }
    if (query.search) {
      rates.where(builder => builder.whereILike('region_code', `%${query.search}%`).orWhereILike('description', `%${query.search}%`));
    }
    for (const [field, value, operator] of [
      ['created_at', query.created_from, '>='], ['created_at', query.created_to, '<='],
      ['updated_at', query.updated_from, '>='], ['updated_at', query.updated_to, '<='],
    ] as const) {
      if (value !== undefined) rates.where(field, operator, value);
    }
    const count = await rates.clone().count('* as total').first();
    const rows = await rates.orderBy(sort, order).orderBy('tax_rate_id', 'asc').limit(limit).offset((page - 1) * limit).select('*');
    const dateValue = (value: unknown) => value instanceof Date ? value.toISOString() : value;
    return {
      total: Number(count?.total ?? 0),
      data: rows.map(row => taxRateResponseSchema.parse({
        ...row,
        tax_percentage: Number(row.tax_percentage),
        cap_amount: normalizeTaxCapAmount(row.cap_amount),
        currency_code: row.currency_code ?? null,
        start_date: dateValue(row.start_date), end_date: dateValue(row.end_date),
        created_at: dateValue(row.created_at), updated_at: dateValue(row.updated_at),
      })),
    };
  }

  // ============================================================================
  // TRANSACTION MANAGEMENT
  // ============================================================================

  /**
   * Create a new financial transaction
   */
  async createTransaction(
    data: CreateTransactionRequest,
    context: ServiceContext
  ): Promise<FinancialResponse<TransactionResponse>> {
    await this.validatePermissions('create', 'transaction', context);
    
    const { knex } = await this.getKnex();
    
    return withTransaction(knex, async (trx) => {
      await this.assertCreatableTransaction(trx, context.tenant, data);

      // Calculate balance after transaction
      const lastTransaction = await tenantDb(trx, context.tenant).table('transactions')
        .where('client_id', data.client_id)
        .orderBy('created_at', 'desc')
        .first();
      
      const balanceAfter = (lastTransaction?.balance_after || 0) + data.amount;
      
      const transactionData = {
        ...data,
        transaction_id: uuidv4(),
        balance_after: balanceAfter,
        status: data.status || 'completed',
        created_at: new Date().toISOString()
      };

      const [transaction] = await tenantDb(trx, context.tenant).table('transactions')
        .insert(transactionData)
        .returning('*');

      // Client credit balance is derived from credit_tracking; nothing to sync.

      // Audit log
      await auditLog(trx, {
        tenant: context.tenant,
        userId: context.userId,
        viaPrincipalUserId: context.viaPrincipalUserId ?? null,
        operation: 'transaction_created',
        tableName: 'transactions',
        recordId: transaction.transaction_id,
        changedData: transactionData,
        details: { action: 'Created financial transaction', type: data.type }
      });

      return {
        data: transaction,
        links: this.generateHATEOASLinks('transactions', transaction.transaction_id, context)
      };
    });
  }

  /**
   * Generic create. Replaces BaseService.create so it refuses the same rows as
   * createTransaction.
   */
  async create(data: Partial<ITransaction>, context: ServiceContext): Promise<ITransaction> {
    return this.mutationTransaction(context, async (trx) => {
      await this.assertCreatableTransaction(trx, context.tenant, data);
      const [result] = await this.buildTenantScopedQuery(trx, context)
        .insert(await this.addCreateAuditFields(trx, data, context))
        .returning('*');
      return result as ITransaction;
    });
  }

  /**
   * Generic edit. Replaces BaseService.update so the checks and the write share
   * one transaction. It also refuses to turn a row into what the create paths
   * refuse to write.
   */
  async update(id: string, data: Partial<ITransaction>, context: ServiceContext): Promise<ITransaction> {
    return this.mutationTransaction(context, async (trx) => {
      const existing = await this.lockUnlinkedTransaction(trx, context.tenant, id, data.invoice_id);
      if (existing) {
        // Knex leaves a column alone when its patch value is undefined.
        const next = {
          ...existing,
          ...Object.fromEntries(Object.entries(data).filter(([, value]) => value !== undefined)),
        };
        if ((data.type || data.invoice_id) && next.invoice_id && INVOICE_SETTLEMENT_TYPES.has(next.type)) {
          await assertNotLinkedRefundNote(trx, context.tenant, next.invoice_id);
        }
        await this.assertNotForgedRestoration(trx, context.tenant, next);
      }

      const [result] = await this.buildTenantScopedQuery(trx, context)
        .where(this.primaryKey, id)
        .update(await this.addUpdateAuditFields(trx, data, context))
        .returning('*');
      if (!result) {
        throw new Error('Resource not found or permission denied');
      }
      return result as ITransaction;
    });
  }

  /** Generic delete, reachable through the financial controller's `delete()` routes. */
  async delete(id: string, context: ServiceContext): Promise<void> {
    await this.mutationTransaction(context, async (trx) => {
      await this.lockUnlinkedTransaction(trx, context.tenant, id);
      await this.buildTenantScopedQuery(trx, context).where(this.primaryKey, id).delete();
    });
  }

  /** What no create path may write. */
  private async assertCreatableTransaction(
    trx: Knex.Transaction,
    tenant: string,
    row: Partial<ITransaction>
  ): Promise<void> {
    if (row.invoice_id && row.type && INVOICE_SETTLEMENT_TYPES.has(row.type)) {
      await assertNotLinkedRefundNote(trx, tenant, row.invoice_id);
    }
    await this.assertNotForgedRestoration(trx, tenant, row);
  }

  /** A forged restoration would make a void skip the real one. */
  private async assertNotForgedRestoration(
    trx: Knex.Transaction,
    tenant: string,
    row: Partial<ITransaction>
  ): Promise<void> {
    if (await restoresLinkedCreditApplication(trx, tenant, row)) {
      throw new ConflictError(LINKED_RESTORATION_MESSAGE);
    }
  }

  /**
   * Locks a transaction for a generic edit or delete and refuses the ledger rows
   * of an AlgaPay refund correction. Invoice locks come first, in invoice_id
   * order, and the linked check runs under them.
   */
  private async lockUnlinkedTransaction(
    trx: Knex.Transaction,
    tenant: string,
    transactionId: string,
    targetInvoiceId?: string
  ) {
    const db = tenantDb(trx, tenant);
    const row = () => db.table('transactions').where('transaction_id', transactionId);
    const seen = await row().first('invoice_id');
    const invoiceIds = [seen?.invoice_id, targetInvoiceId].filter(Boolean) as string[];
    if (invoiceIds.length > 0) {
      await db.table('invoices')
        .whereIn('invoice_id', invoiceIds)
        .orderBy('invoice_id')
        .forUpdate()
        .select('invoice_id');
    }

    const existing = await row().forUpdate().first();
    if (!existing) return undefined;
    if (existing.invoice_id && !invoiceIds.includes(existing.invoice_id)) {
      throw new ConflictError('The transaction changed while it was being updated. Please try again.');
    }
    if (await isLinkedAdjustmentTransaction(trx, tenant, existing)) {
      throw new ConflictError(LINKED_TRANSACTION_MESSAGE);
    }
    return existing;
  }

  /**
   * Get transaction by ID with related information
   */
  async getTransaction(
    transactionId: string,
    context: ServiceContext
  ): Promise<FinancialResponse<TransactionResponse> | null> {
    await this.validatePermissions('read', 'transaction', context);
    
    const { knex } = await this.getKnex();
    
    const transaction = await tenantDb(knex, context.tenant).table('transactions')
      .where('transaction_id', transactionId)
      .first();

    if (!transaction) return null;

    return {
      data: transaction,
      links: this.generateHATEOASLinks('transactions', transactionId, context)
    };
  }

  /**
   * List transactions with advanced filtering
   */
  async listTransactions(
    query: TransactionListQuery,
    context: ServiceContext
  ): Promise<ListResult<FinancialResponse<TransactionResponse>>> {
    await this.validatePermissions('read', 'transaction', context);
    
    const { knex } = await this.getKnex();
    
    const {
      page = 1,
      limit = 25,
      client_id,
      type,
      status,
      amount_min,
      amount_max,
      has_expiration,
      search,
      sort = 'created_at',
      order = 'desc'
    } = query;

    const scopedDb = tenantDb(knex, context.tenant);
    let dataQuery = scopedDb.table('transactions as t');
    dataQuery = scopedDb.tenantJoin(dataQuery, 'clients as c', 't.client_id', 'c.client_id', { type: 'left' });
    dataQuery = scopedDb.tenantJoin(dataQuery, 'invoices as i', 't.invoice_id', 'i.invoice_id', { type: 'left' });

    let countQuery = scopedDb.table('transactions');

    // Apply filters
    if (client_id) {
      dataQuery = dataQuery.where('t.client_id', client_id);
      countQuery = countQuery.where('client_id', client_id);
    }

    if (type) {
      dataQuery = dataQuery.where('t.type', type);
      countQuery = countQuery.where('type', type);
    }

    if (status) {
      dataQuery = dataQuery.where('t.status', status);
      countQuery = countQuery.where('status', status);
    }

    if (amount_min !== undefined) {
      dataQuery = dataQuery.where('t.amount', '>=', amount_min);
      countQuery = countQuery.where('amount', '>=', amount_min);
    }

    if (amount_max !== undefined) {
      dataQuery = dataQuery.where('t.amount', '<=', amount_max);
      countQuery = countQuery.where('amount', '<=', amount_max);
    }

    if (has_expiration !== undefined) {
      if (has_expiration) {
        dataQuery = dataQuery.whereNotNull('t.expiration_date');
        countQuery = countQuery.whereNotNull('expiration_date');
      } else {
        dataQuery = dataQuery.whereNull('t.expiration_date');
        countQuery = countQuery.whereNull('expiration_date');
      }
    }

    if (search) {
      dataQuery = dataQuery.where(builder => {
        builder.whereILike('t.description', `%${search}%`)
               .orWhereILike('t.reference_number', `%${search}%`)
               .orWhereILike('c.client_name', `%${search}%`);
      });
      countQuery = countQuery.where(builder => {
        builder.whereILike('description', `%${search}%`)
               .orWhereILike('reference_number', `%${search}%`);
      });
    }

    // transactions has created_at but no updated_at, so created_* maps and
    // updated_* is declared unsupported (null) and rejected.
    this.applyRangeFilters(dataQuery, query, {
      created_from: 't.created_at',
      created_to: 't.created_at',
      updated_from: null,
      updated_to: null,
    });
    this.applyRangeFilters(countQuery, query, {
      created_from: 'created_at',
      created_to: 'created_at',
      updated_from: null,
      updated_to: null,
    });

    // Sorting and pagination
    dataQuery = dataQuery
      .select(
        't.*',
        'c.client_name',
        'i.invoice_number'
      )
      .orderBy(`t.${sort}`, order)
      .limit(limit)
      .offset((page - 1) * limit);

    const [transactions, [{ count }]] = await Promise.all([
      dataQuery,
      countQuery.count('* as count') as unknown as Promise<Array<{ count: string }>>
    ]);

    const transactionsWithLinks = transactions.map(transaction => ({
      data: transaction,
      links: this.generateHATEOASLinks('transactions', transaction.transaction_id, context)
    }));

    return {
      data: transactionsWithLinks,
      total: parseInt(count as string)
    };
  }

  /**
   * List invoices for financial operations.
   */
  async listInvoices(
    query: InvoiceListQuery,
    context: ServiceContext
  ): Promise<ListResult<FinancialResponse<InvoiceResponse>>> {
    const { knex } = await this.getKnex();

    const {
      page = 1,
      limit = 25,
      client_id,
      status,
      billing_cycle_id,
      amount_min,
      amount_max,
      is_manual,
      has_credit_applied,
      search,
      sort = 'created_at',
      order = 'desc',
    } = query;

    const sortableFields = new Set([
      'created_at',
      'updated_at',
      'invoice_number',
      'invoice_date',
      'due_date',
      'total_amount',
      'status',
    ]);
    const sortField = sortableFields.has(String(sort)) ? String(sort) : 'created_at';

    const scopedDb = tenantDb(knex, context.tenant);
    let dataQuery = scopedDb.table('invoices as i');
    dataQuery = scopedDb.tenantJoin(dataQuery, 'clients as c', 'i.client_id', 'c.client_id', { type: 'left' });

    let countQuery = scopedDb.table('invoices as i');

    if (client_id) {
      dataQuery = dataQuery.where('i.client_id', client_id);
      countQuery = countQuery.where('i.client_id', client_id);
    }

    if (status) {
      dataQuery = dataQuery.where('i.status', status);
      countQuery = countQuery.where('i.status', status);
    }

    if (billing_cycle_id) {
      dataQuery = dataQuery.where('i.billing_cycle_id', billing_cycle_id);
      countQuery = countQuery.where('i.billing_cycle_id', billing_cycle_id);
    }

    // Common created_/updated_ plus the due-date window; unsupported range keys
    // throw rather than returning unfiltered invoices.
    const invoiceRangeColumns = {
      created_from: 'i.created_at',
      created_to: 'i.created_at',
      updated_from: 'i.updated_at',
      updated_to: 'i.updated_at',
      due_date_from: 'i.due_date',
      due_date_to: 'i.due_date',
    };
    this.applyRangeFilters(dataQuery, query, invoiceRangeColumns);
    this.applyRangeFilters(countQuery, query, invoiceRangeColumns);

    if (amount_min !== undefined) {
      dataQuery = dataQuery.where('i.total_amount', '>=', amount_min);
      countQuery = countQuery.where('i.total_amount', '>=', amount_min);
    }

    if (amount_max !== undefined) {
      dataQuery = dataQuery.where('i.total_amount', '<=', amount_max);
      countQuery = countQuery.where('i.total_amount', '<=', amount_max);
    }

    if (is_manual !== undefined) {
      dataQuery = dataQuery.where('i.is_manual', is_manual);
      countQuery = countQuery.where('i.is_manual', is_manual);
    }

    if (has_credit_applied !== undefined) {
      if (has_credit_applied) {
        dataQuery = dataQuery.where('i.credit_applied', '>', 0);
        countQuery = countQuery.where('i.credit_applied', '>', 0);
      } else {
        dataQuery = dataQuery.where(builder => {
          builder.whereNull('i.credit_applied').orWhere('i.credit_applied', 0);
        });
        countQuery = countQuery.where(builder => {
          builder.whereNull('i.credit_applied').orWhere('i.credit_applied', 0);
        });
      }
    }

    if (search) {
      dataQuery = dataQuery.where(builder => {
        builder.whereILike('i.invoice_number', `%${search}%`)
          .orWhereILike('c.client_name', `%${search}%`);
      });
      countQuery = countQuery.whereILike('i.invoice_number', `%${search}%`);
    }

    const [invoices, [{ count }]] = await Promise.all([
      dataQuery
        .select('i.*', 'c.client_name')
        .orderBy(`i.${sortField}`, order)
        .limit(limit)
        .offset((page - 1) * limit),
      countQuery.count('* as count') as unknown as Promise<Array<{ count: string }>>,
    ]);

    return {
      data: invoices.map(invoice => ({
        data: invoice,
        links: this.generateHATEOASLinks('invoices', invoice.invoice_id, context),
      })),
      total: parseInt(count as string, 10),
    };
  }

  // ============================================================================
  // CREDIT MANAGEMENT
  // ============================================================================

  /**
   * Apply credit to an invoice.
   *
   * Delegates to the canonical apply-credit engine
   * (creditApplicationService.applyCreditToInvoiceInternal) so this REST path, the
   * invoice REST path, and the UI server action produce identical ledger
   * state for the same input.
   */
  async applyCreditToInvoice(
    request: ApplyCreditToInvoiceRequest,
    context: ServiceContext
  ): Promise<FinancialResponse<{ success: boolean; appliedAmount: number }>> {
    await this.validatePermissions('update', 'credit', context);

    const { knex } = await this.getKnex();

    // Verify the invoice exists up front so the REST contract still 404s.
    const invoice = await tenantDb(knex, context.tenant).table('invoices')
      .where('invoice_id', request.invoice_id)
      .select('invoice_id')
      .first();
    if (!invoice) {
      throw new NotFoundError(`Invoice ${request.invoice_id} not found`);
    }

    let appliedAmount: number;
    try {
      ({ appliedAmount } = await applyCreditToInvoiceInternal(
        context.tenant,
        context.user,
        request.client_id,
        request.invoice_id,
        request.requested_amount,
        {
          authorizeRemoteMutate: (trx) =>
            hasApiContextPermission(context, 'accounting_integrations', 'remote_mutate', trx),
        }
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

    return {
      data: { success: true, appliedAmount },
      links: [
        {
          rel: 'invoice',
          href: `/api/v1/financial/invoices/${request.invoice_id}`,
          method: 'GET',
          description: 'View updated invoice'
        },
        {
          rel: 'client-credits',
          href: `/api/v1/financial/credits?client_id=${request.client_id}`,
          method: 'GET',
          description: 'View client credits'
        }
      ]
    };
  }

  /**
   * Create a prepayment invoice using existing credit actions
   */
  async createPrepaymentInvoice(
    request: CreatePrepaymentInvoiceRequest,
    context: ServiceContext
  ): Promise<FinancialResponse<any>> {
    await this.validatePermissions('create', 'credit', context);

    const { knex } = await this.getKnex();
    const tenant = context.tenant;

    // Verify client exists
    const client = await tenantDb(knex, tenant).table('clients')
      .where('client_id', request.client_id)
      .first();
    if (!client) {
      throw new NotFoundError('Client not found');
    }

    const createdInvoice = await withTransaction(knex, async (trx) => {
      const clientCurrency = client.default_currency_code || 'USD';

      // Generate invoice number
      const invoiceNumber = await SharedNumberingService.getNextNumber('INVOICE', { knex: trx, tenant });
      const { invoiceDate, billingTerms } = await resolveInvoiceDates(trx, tenant, {
        clientId: request.client_id,
      });

      // Create the prepayment invoice. No credit is issued here: the
      // credit_issuance transaction and credit_tracking entry are created at
      // finalization, so a draft prepayment grants nothing. Only a manually
      // chosen expiration is stamped on the invoice; when null, finalization
      // resolves the client/default settings at issue time.
      const [invoice] = await tenantDb(trx, tenant).table('invoices')
        .insert({
          client_id: request.client_id,
          billing_profile_id: billingTerms!.billingProfileId,
          payment_method: billingTerms!.paymentMethod,
          tenant,
          invoice_date: invoiceDate,
          ...invoiceTermSnapshot(billingTerms!, invoiceDate),
          subtotal: request.amount,
          tax: 0,
          total_amount: request.amount,
          status: 'draft',
          invoice_number: invoiceNumber,
          // `billing_period_start/end` stores the invoice window, not a service period.
          // Prepayment credits are not service-backed, so window = invoiceDate. Rename pending.
          billing_period_start: invoiceDate,
          billing_period_end: invoiceDate,
          credit_applied: 0,
          currency_code: clientCurrency,
          is_prepayment: true,
          credit_expiration_date: request.manual_expiration_date
            ? new Date(request.manual_expiration_date).toISOString()
            : null
        })
        .returning('*');

      return invoice;
    });

    return {
      data: createdInvoice,
      links: this.generateHATEOASLinks('invoices', createdInvoice.invoice_id, context)
    };
  }

  /**
   * Transfer credit between clients
   */
  async transferCredit(
    request: TransferCreditRequest,
    context: ServiceContext
  ): Promise<FinancialResponse<ICreditTracking>> {
    await this.validatePermissions('transfer', 'credit', context);

    const { knex } = await this.getKnex();
    const tenant = context.tenant;

    if (request.amount <= 0) {
      throw new BadRequestError('Transfer amount must be greater than zero');
    }

    return withTransaction(knex, async (trx) => {
      // Get source credit
      const sourceCredit = await tenantDb(trx, tenant).table('credit_tracking')
        .where('credit_id', request.source_credit_id)
        .first();

      if (!sourceCredit) {
        throw new NotFoundError(`Source credit with ID ${request.source_credit_id} not found`);
      }
      if (sourceCredit.refund_origin_leg_id) {
        throw new ConflictError('Refund credits cannot be transferred');
      }
      if (sourceCredit.is_expired) {
        throw new ConflictError('Cannot transfer from an expired credit');
      }
      if (Number(sourceCredit.remaining_amount) < request.amount) {
        throw new ConflictError(`Insufficient remaining amount (${sourceCredit.remaining_amount}) for transfer of ${request.amount}`);
      }

      // Verify target client
      const targetClient = await tenantDb(trx, tenant).table('clients')
        .where('client_id', request.target_client_id)
        .first();
      if (!targetClient) {
        throw new NotFoundError(`Target client with ID ${request.target_client_id} not found`);
      }

      // Credits never change currency.
      const transferCurrency = sourceCredit.currency_code || 'USD';
      if ((targetClient.default_currency_code || 'USD') !== transferCurrency) {
        throw new ConflictError('Credits cannot mix currencies: the target client uses a different currency');
      }

      const now = new Date().toISOString();

      // 1. Reduce source credit remaining amount
      const newSourceRemaining = Number(sourceCredit.remaining_amount) - request.amount;
      await tenantDb(trx, tenant).table('credit_tracking')
        .where('credit_id', request.source_credit_id)
        .update({ remaining_amount: newSourceRemaining, updated_at: now });

      // 2. Create transfer-out transaction for source
      await tenantDb(trx, tenant).table('transactions').insert({
        transaction_id: uuidv4(),
        client_id: sourceCredit.client_id,
        amount: -request.amount,
        type: 'credit_transfer',
        status: 'completed',
        description: request.reason || `Credit transferred to client ${request.target_client_id}`,
        created_at: now,
        tenant,
        related_transaction_id: sourceCredit.transaction_id,
        currency_code: transferCurrency,
        metadata: { transfer_to: request.target_client_id, transfer_reason: request.reason || 'Administrative transfer' }
      });

      // 3. Create transfer-in transaction for target
      const targetTransactionId = uuidv4();
      await tenantDb(trx, tenant).table('transactions').insert({
        transaction_id: targetTransactionId,
        client_id: request.target_client_id,
        amount: request.amount,
        type: 'credit_transfer',
        status: 'completed',
        description: request.reason || `Credit transferred from client ${sourceCredit.client_id}`,
        created_at: now,
        tenant,
        currency_code: transferCurrency,
        metadata: { transfer_from: sourceCredit.client_id, transfer_reason: request.reason || 'Administrative transfer', source_credit_id: request.source_credit_id }
      });

      // 4. Create new credit tracking for target
      // (both clients' derived balances move via the tracking rows)
      const newCreditId = uuidv4();
      const [newCredit] = await tenantDb(trx, tenant).table('credit_tracking').insert({
        credit_id: newCreditId,
        tenant,
        client_id: request.target_client_id,
        transaction_id: targetTransactionId,
        amount: request.amount,
        remaining_amount: request.amount,
        created_at: now,
        expiration_date: sourceCredit.expiration_date,
        is_expired: false,
        updated_at: now,
        currency_code: transferCurrency
      }).returning('*');

      return {
        data: newCredit,
        links: this.generateHATEOASLinks('credits', newCredit.credit_id, context)
      };
    });
  }

  /**
   * List client credits with detailed information
   */
  async listClientCredits(
    query: CreditListQuery,
    context: ServiceContext
  ): Promise<ListResult<FinancialResponse<CreditTrackingResponse>>> {
    await this.validatePermissions('read', 'credit', context);

    const {
      page = 1,
      limit = 25,
      client_id,
      invoice_id,
      include_expired = false,
    } = query;

    if (!client_id) {
      throw new BadRequestError('Client ID is required for credit listing');
    }

    const { knex } = await this.getKnex();
    const tenant = context.tenant;
    const offset = (page - 1) * limit;

    // Build base query
    let baseQuery = tenantDb(knex, tenant).table('credit_tracking')
      .where('credit_tracking.client_id', client_id);

    if (invoice_id) {
      const invoice = await findCreditTargetInvoice(knex, tenant, client_id, invoice_id);
      if (!invoice) throw new NotFoundError('Invoice not found');
      restrictRefundCreditEligibility(baseQuery, knex, tenant, invoice);
    } else if (!include_expired) {
      restrictRefundCreditEligibility(baseQuery, knex, tenant);
    }
    if (!include_expired) {
      baseQuery = baseQuery.where('credit_tracking.is_expired', false);
    }

    // Common created_/updated_ range filters; unsupported keys throw.
    baseQuery = this.applyRangeFilters(baseQuery, query, {
      created_from: 'credit_tracking.created_at',
      created_to: 'credit_tracking.created_at',
      updated_from: 'credit_tracking.updated_at',
      updated_to: 'credit_tracking.updated_at',
    });

    // Count
    const [{ count }] = (await baseQuery.clone().count('credit_id as count')) as Array<{ count: string }>;
    const total = parseInt(count as string);

    // Fetch credits with transaction details
    const credits = await baseQuery
      .clone()
      .select('credit_tracking.*')
      .modify((q) => tenantDb(knex, tenant).tenantJoin(q, 'transactions', 'credit_tracking.transaction_id', 'transactions.transaction_id', { type: 'left' }))
      .select({ transaction_description: 'transactions.description', transaction_type: 'transactions.type', invoice_id: 'transactions.invoice_id', transaction_date: 'transactions.created_at' })
      .orderBy([
        { column: 'is_expired', order: 'asc' },
        { column: 'expiration_date', order: 'asc', nulls: 'last' },
        { column: 'credit_tracking.created_at', order: 'desc' }
      ])
      .limit(limit)
      .offset(offset);

    const creditsWithLinks = credits.map((credit: any) => ({
      data: credit,
      links: this.generateHATEOASLinks('credits', credit.credit_id, context)
    }));

    return {
      data: creditsWithLinks,
      total
    };
  }

    // ============================================================================
  // BILLING AND INVOICING
  // ============================================================================

  /**
   * Calculate billing for a client and period
   */
  async calculateBilling(
    clientId: string,
    periodStart: string,
    periodEnd: string,
    context?: ServiceContext
  ): Promise<FinancialResponse<BillingCalculationResult>> {
    if (context) {
      await this.validatePermissions('read', 'billing', context);
    }
    
    const billingEngine = new BillingEngineClass();
    const result = await billingEngine.calculateBillingForExecutionWindow(
      clientId,
      periodStart,
      periodEnd,
    );

    // Calculate tax amounts
    let totalTaxAmount = 0;
    for (const charge of result.charges) {
      if (charge.is_taxable && charge.total > 0) {
        const taxResult = await this.taxService.calculateTax(
          clientId,
          charge.total,
          periodEnd,
          charge.tax_region || 'default'
        ).catch(throwTaxCalculationApiError);
        totalTaxAmount += taxResult.taxAmount;
      }
    }

    const billingResult: BillingCalculationResult = {
      charges: result.charges.map((charge: any) => ({
        ...charge,
        service_name: charge.service_name || charge.description || 'Service'
      })),
      total_amount: result.charges.reduce((sum, charge) => sum + charge.total, 0),
      tax_amount: totalTaxAmount,
      discounts: [],
      adjustments: [],
      final_amount: result.charges.reduce((sum, charge) => sum + charge.total, 0) + totalTaxAmount,
      period_start: periodStart,
      period_end: periodEnd
    };

    return {
      data: billingResult,
      links: context ? [
        {
          rel: 'generate-invoice',
          href: `/api/v1/financial/invoices`,
          method: 'POST',
          description: 'Generate invoice from billing calculation'
        },
        {
          rel: 'client',
          href: `/api/v1/clients/${clientId}`,
          method: 'GET',
          description: 'View client details'
        }
      ] : []
    };
  }

  // ============================================================================
  // PAYMENT METHODS
  // ============================================================================

  /**
   * Create a new payment method
   */
  async createPaymentMethod(
    data: CreatePaymentMethodRequest,
    context: ServiceContext
  ): Promise<FinancialResponse<PaymentMethodResponse>> {
    await this.validatePermissions('create', 'payment_method', context);
    
    const { knex } = await this.getKnex();
    
    return withTransaction(knex, async (trx) => {
      // A card belongs to one paying entity (F102). Unsegmented clients resolve
      // to their single default profile, so this is invisible to them.
      const billingProfileId = await resolvePaymentBillingProfileId(
        trx,
        context.tenant,
        data.client_id,
        (data as { billing_profile_id?: string }).billing_profile_id ?? null
      );

      const paymentMethodData = {
        ...data,
        billing_profile_id: billingProfileId,
        payment_method_id: uuidv4(),
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString()
      };

      // If this is set as default, unset the other defaults *for this profile*.
      // Clearing the whole client would strip a sibling entity of its default
      // card as a side effect of someone else setting theirs (F104).
      if (data.is_default) {
        await clearDefaultPaymentMethod(trx, context.tenant, data.client_id, billingProfileId);
      }

      const [paymentMethod] = await tenantDb(trx, context.tenant).table('payment_methods')
        .insert(paymentMethodData)
        .returning('*');

      await auditLog(trx, {
        tenant: context.tenant,
        userId: context.userId,
        viaPrincipalUserId: context.viaPrincipalUserId ?? null,
        operation: 'payment_method_created',
        tableName: 'payment_methods',
        recordId: paymentMethod.payment_method_id,
        changedData: paymentMethodData,
        details: { action: 'Created payment method', type: data.type }
      });

      return {
        data: paymentMethod,
        links: [
          {
            rel: 'self',
            href: `/api/v1/financial/payment-methods/${paymentMethod.payment_method_id}`,
            method: 'GET',
            description: 'Get payment method details'
          },
          {
            rel: 'client',
            href: `/api/v1/clients/${data.client_id}`,
            method: 'GET',
            description: 'View client details'
          }
        ]
      };
    });
  }

  /**
   * List payment methods.
   */
  async listPaymentMethods(
    query: PaymentMethodListQuery,
    context: ServiceContext
  ): Promise<ListResult<FinancialResponse<PaymentMethodResponse>>> {
    const { knex } = await this.getKnex();

    const {
      page = 1,
      limit = 25,
      client_id,
      type,
      is_default,
      exclude_deleted = true,
      search,
      sort = 'created_at',
      order = 'desc',
    } = query;

    const sortableFields = new Set(['created_at', 'updated_at', 'type', 'is_default']);
    const sortField = sortableFields.has(String(sort)) ? String(sort) : 'created_at';

    const scopedDb = tenantDb(knex, context.tenant);
    let dataQuery = scopedDb.table('payment_methods as pm');
    dataQuery = scopedDb.tenantJoin(dataQuery, 'clients as c', 'pm.client_id', 'c.client_id', { type: 'left' });

    let countQuery = scopedDb.table('payment_methods as pm');

    if (client_id) {
      dataQuery = dataQuery.where('pm.client_id', client_id);
      countQuery = countQuery.where('pm.client_id', client_id);
    }

    if (type) {
      dataQuery = dataQuery.where('pm.type', type);
      countQuery = countQuery.where('pm.type', type);
    }

    if (is_default !== undefined) {
      dataQuery = dataQuery.where('pm.is_default', is_default);
      countQuery = countQuery.where('pm.is_default', is_default);
    }

    if (exclude_deleted) {
      dataQuery = dataQuery.where('pm.is_deleted', false);
      countQuery = countQuery.where('pm.is_deleted', false);
    }

    if (search) {
      dataQuery = dataQuery.where(builder => {
        builder.whereILike('c.client_name', `%${search}%`)
          .orWhereILike('pm.last4', `%${search}%`);
      });
      countQuery = countQuery.whereILike('pm.last4', `%${search}%`);
    }

    const paymentMethodRangeColumns = {
      created_from: 'pm.created_at',
      created_to: 'pm.created_at',
      updated_from: 'pm.updated_at',
      updated_to: 'pm.updated_at',
    };
    this.applyRangeFilters(dataQuery, query, paymentMethodRangeColumns);
    this.applyRangeFilters(countQuery, query, paymentMethodRangeColumns);

    const [paymentMethods, [{ count }]] = await Promise.all([
      dataQuery
        .select('pm.*', 'c.client_name')
        .orderBy(`pm.${sortField}`, order)
        .limit(limit)
        .offset((page - 1) * limit),
      countQuery.count('* as count') as unknown as Promise<Array<{ count: string }>>,
    ]);

    return {
      data: paymentMethods.map(paymentMethod => ({
        data: paymentMethod,
        links: [
          {
            rel: 'self',
            href: `/api/v1/financial/payment-methods/${paymentMethod.payment_method_id}`,
            method: 'GET',
            description: 'Get payment method details',
          },
          {
            rel: 'client',
            href: `/api/v1/clients/${paymentMethod.client_id}`,
            method: 'GET',
            description: 'View client details',
          },
        ],
      })),
      total: parseInt(count as string, 10),
    };
  }

  // ============================================================================
  // FINANCIAL REPORTING
  // ============================================================================

  /**
   * Generate account balance report for a client
   */
  async getAccountBalanceReport(
    clientId: string,
    asOfDate?: string,
    context?: ServiceContext
  ): Promise<FinancialResponse<AccountBalanceReport>> {
    if (context) {
      await this.validatePermissions('read', 'financial_report', context);
    }
    
    const { knex, tenant: defaultTenant } = await this.getKnex();
    const tenant = context?.tenant || defaultTenant;
    const reportDate = asOfDate || new Date().toISOString();
    
    // Get current credit balance
    const client = await tenantDb(knex, tenant).table('clients')
      .where('client_id', clientId)
      .first();

    if (!client) {
      throw new NotFoundError('Client not found');
    }

    // Current holdings include restricted refund credit.
    const now = new Date().toISOString();
    const heldCredits = await tenantDb(knex, tenant).table('credit_tracking')
      .where('client_id', clientId)
      .where('is_expired', false)
      .where(function() {
        this.whereNull('expiration_date')
            .orWhere('expiration_date', '>', now);
      })
      .sum('remaining_amount as total');

    // Get expired credits
    const expiredCredits = await tenantDb(knex, tenant).table('credit_tracking')
      .where('client_id', clientId)
      .where('is_expired', true)
      .sum('amount as total');

    // Get pending invoices (balance due is derived: total − credit applied)
    const pendingInvoices = (await tenantDb(knex, tenant).table('invoices')
      .where('client_id', clientId)
      .where('status', 'sent')
      .sum({ total: knex.raw('total_amount - COALESCE(credit_applied, 0)') })) as Array<{ total: string | number | null }>;

    // Get overdue invoices
    const overdueInvoices = (await tenantDb(knex, tenant).table('invoices')
      .where('client_id', clientId)
      .where('status', 'overdue')
      .sum({ total: knex.raw('total_amount - COALESCE(credit_applied, 0)') })) as Array<{ total: string | number | null }>;

    // Get last payment
    const lastPayment = await tenantDb(knex, tenant).table('transactions')
      .where('client_id', clientId)
      .where('type', 'payment')
      .orderBy('created_at', 'desc')
      .first();

    const report: AccountBalanceReport = {
      client_id: clientId,
      current_balance: Number((heldCredits as Array<{ total: string }>)[0]?.total) || 0,
      available_credit: await getAvailableCredit(knex, tenant, clientId),
      expired_credit: Number((expiredCredits as Array<{ total: string }>)[0]?.total) || 0,
      pending_invoices: Number(pendingInvoices[0]?.total) || 0,
      overdue_amount: Number(overdueInvoices[0]?.total) || 0,
      last_payment_date: lastPayment?.created_at,
      last_payment_amount: lastPayment?.amount,
      as_of_date: reportDate
    };

    return {
      data: report,
      links: context ? [
        {
          rel: 'client',
          href: `/api/v1/clients/${clientId}`,
          method: 'GET',
          description: 'View client details'
        },
        {
          rel: 'aging-report',
          href: `/api/v1/financial/reports/aging?client_id=${clientId}`,
          method: 'GET',
          description: 'View aging report'
        }
      ] : []
    };
  }

  /**
   * Generate aging report for outstanding invoices.
   *
   * "Outstanding" is the one definition the whole product ages on (see
   * `shared/billingClients/arAgingReport.ts`): a finalized, non-prepayment
   * invoice whose total, less applied credit and less net payments (refunds and
   * reversals included, since they are negative rows), is still above zero, and
   * which has not been voided or marked paid. Reading
   * `status IN ('sent','overdue')` and ignoring payments reported money as owed
   * that had already been paid, which is not a number a collector can act on;
   * dropping the status gate entirely would admit voided invoices, which keep
   * their gross total, so the receivable test is explicit instead. An
   * unreadable due date is treated as current rather than as 90+ days overdue:
   * `invoices.due_date` is NOT NULL today, so this only guards against the date
   * arithmetic on a null silently becoming an accusation.
   */
  async getAgingReport(
    clientId?: string,
    context?: ServiceContext
  ): Promise<FinancialResponse<AgingReport>> {
    if (context) {
      await this.validatePermissions('read', 'financial_report', context);
    }

    const { knex, tenant: defaultTenant } = await this.getKnex();
    const tenant = context?.tenant || defaultTenant;
    const reportDate = new Date();
    const timeZone = await resolveEffectiveTimeZone(knex, tenant, context?.user?.user_id ?? context?.userId);
    const today = localDateForInstant(reportDate, timeZone).toString();

    const scopedDb = tenantDb(knex, tenant);
    let query = scopedDb.table('invoices as i');
    query = scopedDb.tenantJoin(query, 'clients as c', 'i.client_id', 'c.client_id')
      .andWhere(function nonPrepayment(this: Knex.QueryBuilder) {
        this.whereNull('i.is_prepayment').orWhere('i.is_prepayment', false);
      });
    query = whereInvoiceIsReceivable(query, 'i');
    query = whereInvoiceIsUnpaid(query, 'i');
    // Finalized means stamped OR no longer a draft, the same rule the invoice
    // tabs and the AR aging screen read. `finalized_at IS NOT NULL` alone hid
    // every invoice finalized by a path that never stamped the column, so this
    // endpoint answered 0 for clients that owe money.
    query = whereInvoiceIsFinalized(query, 'i');

    if (clientId) {
      query = query.where('i.client_id', clientId);
    }

    // A client-restricted caller (bundle rule) sees their own clients' receivables
    // only, and asking about a client outside that set is refused rather than
    // answered with an empty report. An API key resolves to its owning user, so
    // the same rule applies to key traffic.
    const caller = context?.user ?? (context?.userId ? { user_id: context.userId, tenant } : null);
    if (caller) {
      const scope = await resolveReportClientScope(knex, { tenant, user: caller as any, resources: AR_AGING_SCOPE_RESOURCES });
      if (scope.narrowed) {
        const narrowed = scope.narrowTable(query, 'invoices as i');
        if (narrowed.ok === false) {
          throw new ForbiddenError('Permission denied: this report cannot be limited to your clients');
        }
        if (clientId && !(await scope.permitsClient(knex, tenant, clientId))) {
          throw new ForbiddenError('Permission denied: Cannot read this client');
        }
      }
    }

    const invoices = await query.select(
      'i.invoice_id', 'i.client_id', 'i.currency_code', 'i.total_amount', 'i.credit_applied',
      'c.client_name', 'c.default_currency_code',
      knex.raw("to_char(i.due_date AT TIME ZONE 'UTC', 'YYYY-MM-DD') as due_day"),
    );
    const paidByInvoice = await this.netPaymentsByInvoice(
      knex, tenant, invoices.map(invoice => invoice.invoice_id), today, timeZone,
    );
    const sections = buildArAgingSections(invoices.map(invoice => ({
      invoiceId: invoice.invoice_id,
      invoiceNumber: null,
      clientId: invoice.client_id,
      clientName: invoice.client_name,
      currencyCode: invoice.currency_code,
      dueDate: invoice.due_day,
      totalAmount: invoice.total_amount,
      creditApplied: invoice.credit_applied,
      paidAmount: paidByInvoice.get(invoice.invoice_id) ?? 0,
    })), Date.parse(`${today}T00:00:00Z`));

    // The original API has one numeric summary and its matching client rows.
    // Keep that projection in the configured currency when present, otherwise
    // the first outstanding currency. Never combine sections to populate it.
    const preferred = (clientId && invoices[0]?.default_currency_code) ||
      (await scopedDb.table('default_billing_settings').first('default_currency_code'))?.default_currency_code || 'USD';
    if (!sections.length) {
      sections.push({ currencyCode: preferred, clients: [], totals: emptyArAgingBucketTotals(), total: 0, invoiceCount: 0 });
    }
    const byCurrency = sections.map(({ currencyCode, clients, totals, total }) => ({
      currency_code: currencyCode,
      summary: {
        total_current: totals.current,
        total_30_days: totals.d1To30,
        total_60_days: totals.d31To60,
        total_90_days: totals.d61To90,
        total_over_90_days: totals.d90Plus,
        grand_total: total,
      },
      clients: clients.map(row => ({
        currency_code: currencyCode,
        client_id: row.clientId,
        client_name: row.clientName,
        current: row.buckets.current,
        days_30: row.buckets.d1To30,
        days_60: row.buckets.d31To60,
        days_90: row.buckets.d61To90,
        days_over_90: row.buckets.d90Plus,
        total_outstanding: row.total,
      })),
    }));
    const report: AgingReport = {
      report_date: reportDate.toISOString(),
      ...(byCurrency.find(section => section.currency_code === preferred) ?? byCurrency[0]),
      by_currency: byCurrency,
    };

    return {
      data: report,
      links: context ? [
        {
          rel: 'account-balance',
          href: `/api/v1/financial/reports/account-balance${clientId ? `?client_id=${clientId}` : ''}`,
          method: 'GET',
          description: 'View account balance report'
        }
      ] : []
    };
  }

  /**
   * Net payments per invoice, in cents. Read keyed by the invoice ids the
   * caller's (already client-narrowed) query admitted, so no payment row is
   * read for an invoice the caller may not see.
   */
  private async netPaymentsByInvoice(
    knex: Knex,
    tenant: string,
    invoiceIds: string[],
    today: string,
    timeZone: string,
  ): Promise<Map<string, number>> {
    const paid = new Map<string, number>();
    const ids = invoiceIds.filter(Boolean);
    if (ids.length === 0) return paid;

    const CHUNK = 1000;
    for (let index = 0; index < ids.length; index += CHUNK) {
      const rows = await tenantDb(knex, tenant)
        .table('invoice_payments')
        .whereIn('invoice_id', ids.slice(index, index + CHUNK))
        .modify(whereSettledPayment, today, timeZone)
        .groupBy('invoice_id')
        .select('invoice_id')
        .sum({ paid_amount: 'amount' }) as Array<{ invoice_id: string; paid_amount: string | number | null }>;
      for (const row of rows) {
        paid.set(row.invoice_id, (paid.get(row.invoice_id) ?? 0) + Number(row.paid_amount ?? 0));
      }
    }

    return paid;
  }

  /**
   * Get financial analytics with revenue and credit metrics
   */
  async getFinancialAnalytics(
    query: FinancialAnalyticsQuery,
    context: ServiceContext
  ): Promise<FinancialResponse<FinancialAnalytics>> {
    await this.validatePermissions('read', 'financial_report', context);
    
    const { knex } = await this.getKnex();
    const { client_id, date_from, date_to, group_by = 'month' } = query;

    // Financial analytics intentionally stay on invoice / transaction document
    // dates (`created_at`, `due_date`, `finalized_at`) rather than recurring
    // service-period dates. Coverage-based metrics belong in recurring readers
    // and reports, not in these collections-style aggregates.
    // Build date grouping based on group_by parameter
    let dateGrouping: string;
    switch (group_by) {
      case 'day':
        dateGrouping = "DATE_TRUNC('day', created_at)";
        break;
      case 'week':
        dateGrouping = "DATE_TRUNC('week', created_at)";
        break;
      case 'month':
      default:
        dateGrouping = "DATE_TRUNC('month', created_at)";
        break;
    }

    // Revenue analytics
    let revenueQuery = tenantDb(knex, context.tenant).table('invoices')
      .select(
        knex.raw(`${dateGrouping} as period`),
        knex.raw('SUM(total_amount) as total_revenue'),
        knex.raw('SUM(CASE WHEN is_manual = false THEN total_amount ELSE 0 END) as recurring_revenue'),
        knex.raw('SUM(CASE WHEN is_manual = true THEN total_amount ELSE 0 END) as one_time_revenue'),
        knex.raw('SUM(credit_applied) as credit_applied'),
        knex.raw('SUM(total_amount - COALESCE(credit_applied, 0)) as net_revenue'),
        knex.raw('COUNT(*) as invoice_count'),
        knex.raw('AVG(total_amount) as average_invoice_value')
      )
      .whereIn('status', ['sent', 'paid'])
      .modify((qb) => {
        if (date_from && date_to) {
          qb.whereBetween('created_at', [date_from, date_to]);
        }
      })
      .groupBy(knex.raw(dateGrouping))
      .orderBy('period');

    // Credit analytics
    let creditQuery = tenantDb(knex, context.tenant).table('transactions')
      .select(
        knex.raw(`${dateGrouping} as period`),
        knex.raw('SUM(CASE WHEN type IN (\'credit_issuance\', \'credit_issuance_from_negative_invoice\') THEN amount ELSE 0 END) as credits_issued'),
        knex.raw('SUM(CASE WHEN type = \'credit_application\' THEN ABS(amount) ELSE 0 END) as credits_applied'),
        knex.raw('SUM(CASE WHEN type = \'credit_expiration\' THEN ABS(amount) ELSE 0 END) as credits_expired')
      )
      .whereIn('type', [
        'credit_issuance',
        'credit_issuance_from_negative_invoice',
        'credit_application',
        'credit_expiration'
      ])
      .modify((qb) => {
        if (date_from && date_to) {
          qb.whereBetween('created_at', [date_from, date_to]);
        }
      })
      .groupBy(knex.raw(dateGrouping))
      .orderBy('period');

    if (client_id) {
      revenueQuery = revenueQuery.where('client_id', client_id);
      creditQuery = creditQuery.where('client_id', client_id);
    }

    const [revenueData, creditData] = await Promise.all([
      revenueQuery,
      creditQuery
    ]);

    // Calculate additional credit metrics
    const creditAnalytics = await Promise.all(
      creditData.map(async (period: any) => {
        // Current derived credit balance (sum of non-expired remainders)
        const balanceQuery = tenantDb(knex, context.tenant).table('credit_tracking')
          .where('is_expired', false)
          .where((qb: any) => {
            qb.whereNull('expiration_date').orWhere('expiration_date', '>', new Date().toISOString());
          })
          .sum('remaining_amount as total_balance');

        if (client_id) {
          balanceQuery.where('client_id', client_id);
        }

        const balanceResult = await balanceQuery.first();
        const creditBalance = Number(balanceResult?.total_balance) || 0;
        
        // Calculate utilization rate
        const utilizationRate = period.credits_issued > 0 
          ? (period.credits_applied / period.credits_issued) * 100 
          : 0;
        
        // Calculate average credit age (simplified)
        const averageCreditAge = 30; // Placeholder - would need more complex calculation
        
        return {
          period: period.period,
          credits_issued: Number(period.credits_issued) || 0,
          credits_applied: Number(period.credits_applied) || 0,
          credits_expired: Number(period.credits_expired) || 0,
          credit_balance: creditBalance,
          utilization_rate: utilizationRate,
          average_credit_age: averageCreditAge
        };
      })
    );

    const analytics: FinancialAnalytics = {
      revenue: revenueData.map((row: any) => ({
        period: row.period,
        total_revenue: Number(row.total_revenue) || 0,
        recurring_revenue: Number(row.recurring_revenue) || 0,
        one_time_revenue: Number(row.one_time_revenue) || 0,
        credit_applied: Number(row.credit_applied) || 0,
        net_revenue: Number(row.net_revenue) || 0,
        invoice_count: Number(row.invoice_count) || 0,
        average_invoice_value: Number(row.average_invoice_value) || 0
      })),
      credits: creditAnalytics
    };

    return {
      data: analytics,
      links: [
        {
          rel: 'aging-report',
          href: `/api/v1/financial/reports/aging${client_id ? `?client_id=${client_id}` : ''}`,
          method: 'GET',
          description: 'View aging report'
        },
        {
          rel: 'account-balance',
          href: `/api/v1/financial/reports/account-balance${client_id ? `?client_id=${client_id}` : ''}`,
          method: 'GET',
          description: 'View account balance report'
        }
      ]
    };
  }

  // ============================================================================
  // BULK OPERATIONS
  // ============================================================================

  /**
   * Perform bulk finalize or cancel operations on invoices.
   *
   * This is a dispatcher, not an engine: each id is one independent canonical
   * command (BULK_INVOICE_COMMANDS) that owns its invariants, locking and audit
   * row. Permissions are checked before any id is touched and at each item boundary.
   * Send is unsupported until canonical recipient delivery is implemented.
   * There is deliberately no outer transaction — the canonical engines own theirs,
   * so one failing id cannot roll back (or be committed by) another.
   */
  async bulkInvoiceOperation(
    operation: BulkInvoiceOperation,
    context: ServiceContext
  ): Promise<FinancialResponse<BulkOperationResult>> {
    const command = BULK_INVOICE_COMMANDS[operation.operation];
    if (!command) {
      throw new BadRequestError(`Unsupported operation: ${String(operation.operation)}`);
    }

    // Service-level checks protect non-route callers too. Preserve the coarse
    // API surface permission as well as the canonical lifecycle permission.
    await this.validatePermissions('update', 'invoice', context);
    await this.validatePermissions(command.permission, 'invoice', context);

    const { knex } = await this.getKnex();
    const invoices = new InvoiceService();
    const results: BulkOperationResult['results'] = [];

    for (const invoiceId of operation.invoice_ids) {
      try {
        // Recheck at the per-invoice boundary so revoked access cannot authorize
        // later commands in a long batch.
        await this.validatePermissions(command.permission, 'invoice', context);
        const invoice = await command.run(invoices, invoiceId, operation.parameters ?? {}, context);
        results.push({
          id: invoiceId,
          success: true,
          outcome: command.outcome,
          result: {
            invoice_id: invoiceId,
            status: invoice?.status,
            finalized_at: invoice?.finalized_at ?? null,
          },
        });
      } catch (error) {
        if (
          error instanceof NotFoundError ||
          error instanceof ConflictError ||
          error instanceof ForbiddenError ||
          error instanceof BadRequestError
        ) {
          results.push({ id: invoiceId, success: false, error: error.message });
        } else {
          console.error(`[FinancialService.bulkInvoiceOperation] ${operation.operation} failed for ${invoiceId}`, error);
          results.push({ id: invoiceId, success: false, error: 'Unexpected error processing invoice' });
        }
      }
    }

    const successful = results.filter(r => r.success).length;
    const failed = results.length - successful;

    // One summary audit row recording the canonical per-id outcomes. The
    // canonical engines wrote their own per-invoice rows already.
    await withTransaction(knex, (trx) => auditLog(trx, {
      tenant: context.tenant,
      userId: context.userId,
      operation: 'bulk_invoice_operation',
      tableName: 'invoices',
      recordId: 'bulk',
      changedData: { operation: operation.operation, invoice_ids: operation.invoice_ids },
      details: {
        action: `Bulk ${operation.operation} operation`,
        total_requested: operation.invoice_ids.length,
        successful,
        failed,
        results: results.map(r => ({
          id: r.id,
          success: r.success,
          ...(r.outcome ? { outcome: r.outcome } : {}),
          ...(r.error ? { error: r.error } : {}),
        })),
      }
    }));

    const bulkResult: BulkOperationResult = {
      total_requested: operation.invoice_ids.length,
      successful,
      failed,
      results
    };

    return {
      data: bulkResult,
      links: [
        {
          rel: 'invoices',
          href: `/api/v1/financial/invoices`,
          method: 'GET',
          description: 'List invoices'
        }
      ]
    };
  }

  async bulkTransactionOperation(
    operation: BulkTransactionOperation,
    context: ServiceContext
  ): Promise<FinancialResponse<BulkOperationResult>> {
    await this.validatePermissions('update', 'transaction', context);

    const { knex } = await this.getKnex();
    return withTransaction(knex, async (trx) => {
      const results: Array<{ id: string; success: boolean; error?: string; result?: any }> = [];

      // Lock order is invoice first. Sorted, so overlapping batches cannot deadlock.
      await tenantDb(trx, context.tenant).table('invoices')
        .whereIn('invoice_id', tenantDb(trx, context.tenant).table('transactions')
          .whereIn('transaction_id', operation.transaction_ids)
          .whereNotNull('invoice_id')
          .select('invoice_id'))
        .orderBy('invoice_id')
        .forUpdate()
        .select('invoice_id');

      for (const transactionId of operation.transaction_ids) {
        try {
          const existing = await tenantDb(trx, context.tenant).table('transactions')
            .where('transaction_id', transactionId)
            .first();
          if (!existing) {
            throw new NotFoundError('Transaction not found');
          }
          if (await isLinkedAdjustmentTransaction(trx, context.tenant, existing)) {
            throw new ConflictError(LINKED_TRANSACTION_MESSAGE);
          }

          let result: any;
          switch (operation.operation) {
            case 'approve':
              [result] = await tenantDb(trx, context.tenant).table('transactions')
                .where('transaction_id', transactionId)
                .update({ status: 'completed' })
                .returning('*');
              break;

            case 'reject':
              [result] = await tenantDb(trx, context.tenant).table('transactions')
                .where('transaction_id', transactionId)
                .update({ status: 'rejected' })
                .returning('*');
              break;

            case 'reverse': {
              if (existing.status === 'reversed') {
                throw new ConflictError('Transaction is already reversed');
              }
              const reversalAmount = -Number(existing.amount);
              const lastTransaction = await tenantDb(trx, context.tenant).table('transactions')
                .where('client_id', existing.client_id)
                .orderBy('created_at', 'desc')
                .first();
              const balanceAfter = Number(lastTransaction?.balance_after || 0) + reversalAmount;
              // Mirror the original family so the ledger stays self-describing.
              const reversalType =
                ['payment', 'partial_payment', 'prepayment'].includes(existing.type) ? 'payment_reversal'
                : ['refund_full', 'refund_partial'].includes(existing.type) ? 'refund_reversal'
                : 'credit_adjustment';

              const [reversal] = await tenantDb(trx, context.tenant).table('transactions')
                .insert({
                  transaction_id: uuidv4(),
                  client_id: existing.client_id,
                  invoice_id: existing.invoice_id ?? null,
                  amount: reversalAmount,
                  type: reversalType,
                  status: 'completed',
                  description: operation.reason || `Reversal of transaction ${transactionId}`,
                  created_at: new Date().toISOString(),
                  balance_after: balanceAfter,
                  tenant: context.tenant,
                  related_transaction_id: transactionId,
                  currency_code: existing.currency_code
                })
                .returning('*');

              await tenantDb(trx, context.tenant).table('transactions')
                .where('transaction_id', transactionId)
                .update({ status: 'reversed' });

              result = reversal;
              break;
            }

            default:
              throw new BadRequestError(`Unsupported operation: ${operation.operation}`);
          }

          results.push({ id: transactionId, success: true, result });
        } catch (error) {
          results.push({
            id: transactionId,
            success: false,
            error: error instanceof Error ? error.message : 'Unknown error'
          });
        }
      }

      await auditLog(trx, {
        tenant: context.tenant,
        userId: context.userId,
        viaPrincipalUserId: context.viaPrincipalUserId ?? null,
        operation: 'bulk_transaction_operation',
        tableName: 'transactions',
        recordId: 'bulk',
        changedData: operation,
        details: {
          action: `Bulk ${operation.operation} operation`,
          total_requested: operation.transaction_ids.length,
          successful: results.filter(r => r.success).length,
          failed: results.filter(r => !r.success).length
        }
      });

      const bulkResult: BulkOperationResult = {
        total_requested: operation.transaction_ids.length,
        successful: results.filter(r => r.success).length,
        failed: results.filter(r => !r.success).length,
        results
      };

      return {
        data: bulkResult,
        links: [
          { rel: 'transactions', href: `/api/v1/financial/transactions`, method: 'GET', description: 'List transactions' }
        ]
      };
    });
  }

  /**
   * Bulk expire / extend-expiration / transfer existing credits.
   *
   * `expire` forfeits the unused remainder (credit_expiration transaction;
   * the derived balance drops with the tracking row) and flags the credit. `extend_expiration` moves
   * the expiration date. `transfer` reuses transferCredit() to move the
   * remaining amount to another client. Each credit is processed in its own
   * transaction so a single failure is isolated (transferCredit manages its own
   * transaction, so the batch must not share one).
   */
  async bulkCreditOperation(
    operation: BulkCreditOperation,
    context: ServiceContext
  ): Promise<FinancialResponse<BulkOperationResult>> {
    await this.validatePermissions('update', 'credit', context);

    const { knex } = await this.getKnex();
    const results: Array<{ id: string; success: boolean; error?: string; result?: any }> = [];

    for (const creditId of operation.credit_ids) {
      try {
        let result: any;

        if (operation.operation === 'transfer') {
          const targetClientId = operation.parameters?.target_client_id;
          if (!targetClientId) {
            throw new BadRequestError('target_client_id is required for transfer');
          }
          const credit = await tenantDb(knex, context.tenant).table('credit_tracking')
            .where('credit_id', creditId)
            .first();
          if (!credit) {
            throw new NotFoundError('Credit not found');
          }
          const transferred = await this.transferCredit({
            user_id: context.userId,
            source_credit_id: creditId,
            target_client_id: targetClientId,
            amount: Number(credit.remaining_amount),
            reason: operation.parameters?.reason
          }, context);
          result = transferred.data;
        } else {
          result = await withTransaction(knex, async (trx) => {
            const credit = await tenantDb(trx, context.tenant).table('credit_tracking')
              .where('credit_id', creditId)
              .first();
            if (!credit) {
              throw new NotFoundError('Credit not found');
            }
            if (credit.refund_origin_leg_id) {
              throw new ConflictError('Refund credits do not expire');
            }
            const now = new Date().toISOString();

            if (operation.operation === 'expire') {
              if (credit.is_expired) {
                throw new ConflictError('Credit is already expired');
              }
              const remaining = Number(credit.remaining_amount);
              if (remaining > 0) {
                const lastTransaction = await tenantDb(trx, context.tenant).table('transactions')
                  .where('client_id', credit.client_id)
                  .orderBy('created_at', 'desc')
                  .first();
                await tenantDb(trx, context.tenant).table('transactions').insert({
                  transaction_id: uuidv4(),
                  client_id: credit.client_id,
                  amount: -remaining,
                  type: 'credit_expiration',
                  status: 'completed',
                  description: operation.parameters?.reason || `Credit ${creditId} expired`,
                  created_at: now,
                  balance_after: Number(lastTransaction?.balance_after || 0) - remaining,
                  tenant: context.tenant,
                  related_transaction_id: credit.transaction_id,
                  currency_code: credit.currency_code
                });
              }
              const [updated] = await tenantDb(trx, context.tenant).table('credit_tracking')
                .where('credit_id', creditId)
                .update({ is_expired: true, remaining_amount: 0, updated_at: now })
                .returning('*');
              return updated;
            }

            if (operation.operation === 'extend_expiration') {
              const newExpiration = operation.parameters?.expiration_date;
              if (!newExpiration) {
                throw new BadRequestError('parameters.expiration_date is required for extend_expiration');
              }
              const [updated] = await tenantDb(trx, context.tenant).table('credit_tracking')
                .where('credit_id', creditId)
                .update({ expiration_date: newExpiration, is_expired: false, updated_at: now })
                .returning('*');
              return updated;
            }

            throw new BadRequestError(`Unsupported operation: ${operation.operation}`);
          });
        }

        results.push({ id: creditId, success: true, result });
      } catch (error) {
        results.push({
          id: creditId,
          success: false,
          error: error instanceof Error ? error.message : 'Unknown error'
        });
      }
    }

    await withTransaction(knex, async (trx) => {
      await auditLog(trx, {
        tenant: context.tenant,
        userId: context.userId,
        viaPrincipalUserId: context.viaPrincipalUserId ?? null,
        operation: 'bulk_credit_operation',
        tableName: 'credit_tracking',
        recordId: 'bulk',
        changedData: operation,
        details: {
          action: `Bulk ${operation.operation} operation`,
          total_requested: operation.credit_ids.length,
          successful: results.filter(r => r.success).length,
          failed: results.filter(r => !r.success).length
        }
      });
    });

    const bulkResult: BulkOperationResult = {
      total_requested: operation.credit_ids.length,
      successful: results.filter(r => r.success).length,
      failed: results.filter(r => !r.success).length,
      results
    };

    return {
      data: bulkResult,
      links: [
        { rel: 'credits', href: `/api/v1/financial/credits`, method: 'GET', description: 'List credits' }
      ]
    };
  }

  // ============================================================================
  // UTILITY METHODS
  // ============================================================================

  /**
   * Get payment terms list
   */
  async getPaymentTerms(context?: ServiceContext): Promise<FinancialResponse<Array<{ id: string; name: string }>>> {
    const { knex, tenant } = await this.getKnex();

    const terms = (await listPaymentTerms(knex, tenant)).map(({ id, name }) => ({ id, name }));
    return {
      data: terms,
      links: []
    };
  }

  /**
   * Calculate tax for a given amount and region
   */
  async calculateTax(
    clientId: string,
    amount: number,
    taxRegion: string,
    date?: string,
    context?: ServiceContext
  ): Promise<FinancialResponse<{ taxAmount: number; taxRate: number }>> {
    if (context) {
      await this.validatePermissions('read', 'tax', context);
    }
    
    const result = await this.taxService.calculateTax(
      clientId,
      amount,
      date || new Date().toISOString(),
      taxRegion
    ).catch(throwTaxCalculationApiError);

    return {
      data: result,
      links: context ? [
        {
          rel: 'client',
          href: `/api/v1/clients/${clientId}`,
          method: 'GET',
          description: 'View client details'
        }
      ] : []
    };
  }
}
