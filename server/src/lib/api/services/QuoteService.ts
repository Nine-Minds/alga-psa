/**
 * Quote API Service
 * Service layer for quote-related API operations.
 * Delegates to existing billing package models and services.
 */

import { hasApiContextPermission } from '../middleware/apiContextPermission';
import type { Knex } from 'knex';
import { BaseService, ServiceContext, ListOptions, ListResult, tenantDb } from '@alga-psa/db';
import { withTransaction } from '@alga-psa/db';
import { BadRequestError, ConflictError, ForbiddenError, NotFoundError, UnprocessableEntityError, ValidationError } from '../middleware/apiMiddleware';
import { isTaxConfigurationError } from '@alga-psa/billing/errors/manualInvoiceErrors';
import { Quote, QuoteItem, QuoteActivity } from '@alga-psa/billing/models';
import {
  buildQuoteConversionPreview,
  convertQuoteToDraftContract,
  convertQuoteToDraftInvoice,
  convertQuoteToDraftContractAndInvoice,
  convertQuoteToDraftSalesOrder,
  generatePendingQuoteImagePreviews,
  importOrderedQuote,
  OrderedQuoteImportError,
  type OrderedQuoteImportAuthorizer,
  type OrderedQuoteImportInput,
  type OrderedQuoteImportResult,
} from '@alga-psa/billing/services';

import type {
  IQuote,
  IQuoteItem,
  IQuoteListItem,
  QuoteConversionPreview,
} from '@alga-psa/types';

import { createQuoteApiSchema, updateQuoteApiSchema } from '../schemas/quoteSchemas';
import type {
  CreateQuoteApi,
  UpdateQuoteApi,
  CreateQuoteItemApi,
  UpdateQuoteItemApi,
  SendQuoteApi,
  ConvertQuoteApi,
} from '../schemas/quoteSchemas';
import { QUOTE_SORT_FIELDS } from '../schemas/quoteSchemas';
import { QuoteLifecycleCommandError } from '@alga-psa/shared/lib/quotes/quoteLifecycleEvents';
import { lockQuoteCommand, runQuoteLifecycleCommand } from '@alga-psa/shared/lib/quotes/quoteLifecycleCommands';
import { createQuoteActionAuthorizer, type QuoteAction } from '@alga-psa/authorization/quoteActionAuthorization';
import { RequestLocalAuthorizationCache } from '@alga-psa/authorization/kernel';
import { resolveAuthorizationSubject } from '@alga-psa/authorization/subject';
import { getQuoteApprovalWorkflowSettings } from '@alga-psa/billing/lib/quoteApprovalSettings';
import { onQuoteSent } from '@alga-psa/opportunities/lib/quoteLifecycleHooks';
import { QUOTE_ACTIVITY_TYPES, buildApprovalChangesRequestedActivity } from '@alga-psa/billing/lib/quoteActivityTypes';
import { createPredicateGuard } from '../controllers/authorizationKernel';
import { SELF_APPROVAL_AUDIT_METADATA } from '@alga-psa/authorization/quoteSelfApproval';

export interface QuoteListOptions extends ListOptions {
  include_items?: boolean;
  include_client?: boolean;
  status?: string;
  client_id?: string;
  is_template?: boolean;
  search?: string;
}

function throwQuoteApiError(error: unknown): never {
  if (!(error instanceof Error)) {
    throw error;
  }
  // The same 422, with its reason, that a refused invoice gets.
  if (isTaxConfigurationError(error)) {
    throw new UnprocessableEntityError(error.message, { code: error.code, ...error.params });
  }

  const message = error.message;
  if (message.startsWith('Permission denied')) throw new ForbiddenError(message);
  if (error instanceof QuoteLifecycleCommandError || message === 'Quote content can only be edited in draft status') {
    throw new ConflictError(message);
  }
  if (message === 'Quote item location_id must belong to the quote client'
      || message === 'Unlink the opportunity before changing the quote client'
      || message === 'Quote template classification cannot be changed') throw new ValidationError(message);

  if (/^Quote .+ not found in tenant .+$/.test(message)) {
    throw new NotFoundError('Quote not found');
  }

  if (/^Quote item .+ not found in tenant .+$/.test(message)) {
    throw new NotFoundError('Quote item not found');
  }

  if (/^Service .+ not found in tenant .+$/.test(message)) {
    throw new ValidationError('Selected service was not found');
  }

  if (message === 'Quantity must be an integer' || message === 'Unit price must be an integer') {
    throw new ValidationError(message);
  }

  if (
    message.startsWith('Reorder list length') ||
    message.startsWith('Reorder list contains item IDs')
  ) {
    throw new ValidationError(message);
  }

  if (
    message === 'Quote templates cannot be revised' ||
    message === 'Quote content can only be edited in draft status' ||
    message === 'Only sent or rejected quotes can be revised' ||
    message.startsWith('Quote templates cannot be converted') ||
    message.startsWith('Only accepted quotes can be converted') ||
    message.startsWith('Quote does not contain') ||
    message.startsWith('Quotes must be linked to a client') ||
    message.startsWith('Quote already has a converted invoice') ||
    message.startsWith('Product quote item ') ||
    message.startsWith('Product "') ||
    message === 'Quote has already started conversion and cannot be converted to both again' ||
    message === 'Quote must contain both recurring and one-time items to convert to both records'
  ) {
    throw new ConflictError(message);
  }

  throw error;
}

function throwOrderedQuoteImportError(error: unknown): never {
  if (error instanceof OrderedQuoteImportError) {
    switch (error.code) {
      case 'forbidden':
        throw new ForbiddenError(error.message);
      case 'not_found':
        throw new NotFoundError(error.message);
      case 'conflict':
        throw new ConflictError(error.message);
      case 'validation':
        throw new ValidationError('Validation failed', [{ path: error.path, message: error.message }]);
    }
  }
  throw error;
}

export class QuoteService extends BaseService<IQuote> {
  constructor() {
    super({
      tableName: 'quotes',
      primaryKey: 'quote_id',
      tenantColumn: 'tenant',
      auditFields: {
        createdBy: 'created_by',
        updatedBy: 'updated_by',
        createdAt: 'created_at',
        updatedAt: 'updated_at',
      },
      searchableFields: ['title', 'quote_number'],
      defaultSort: 'created_at',
      defaultOrder: 'desc',
    });
  }

  async list(
    options: QuoteListOptions,
    context: ServiceContext,
    filters?: Record<string, any>
  ): Promise<ListResult<IQuoteListItem>> {
    const { knex } = await this.getKnex();

    return withTransaction(knex, async (trx) => {
      const page = options.page ?? 1;
      const limit = options.limit ?? 25;
      const sortBy = options.sort ?? 'created_at';
      const sortOrder = options.order ?? 'desc';

      // orderBy(`q.${sortBy}`) interpolates the value, so an unknown column
      // reached Postgres and surfaced as a 500 (alga-2026-0002902).
      if (!(QUOTE_SORT_FIELDS as readonly string[]).includes(sortBy)) {
        throw new ValidationError(
          `Unsupported sort field '${sortBy}'. Allowed: ${QUOTE_SORT_FIELDS.join(', ')}`
        );
      }
      const isTemplate = options.is_template ?? filters?.is_template ?? false;

      const baseQuery = tenantDb(trx, context.tenant).table('quotes as q')
        .andWhere('q.is_template', isTemplate);

      // Predicates go through the policy guard (quotes are read under the `billing` resource's redactions).
      const guard = await createPredicateGuard(knex, context, 'quote');
      const status = options.status || filters?.status;
      if (status) {
        guard.filter(baseQuery, 'q.status', (qb, c) => { qb.andWhere(c, status); });
      }

      const clientId = options.client_id || filters?.client_id;
      if (clientId) {
        guard.filter(baseQuery, 'q.client_id', (qb, c) => { qb.andWhere(c, clientId); });
      }

      const searchTerm = options.search || filters?.search;
      if (searchTerm) {
        guard.search(baseQuery, ['q.title', 'q.quote_number'], String(searchTerm));
      }

      if (options.include_client !== false) {
        tenantDb(knex, context.tenant).tenantJoin(baseQuery, 'clients as c', 'q.client_id', 'c.client_id', {
          type: 'left',
        });
      }

      const totalResult = await baseQuery.clone().count<{ count: string }>('q.quote_id as count').first();
      const total = Number(totalResult?.count ?? 0);

      const selectColumns = options.include_client !== false
        ? ['q.*', 'c.client_name']
        : ['q.*'];

      const rows = await baseQuery.clone()
        .select(...selectColumns)
        .orderBy(`q.${sortBy}`, sortOrder)
        .limit(limit)
        .offset((page - 1) * limit);

      const data: IQuoteListItem[] = rows.map((row: any) => ({
        ...row,
        display_quote_number: row.quote_number
          ? (row.version > 1 ? `${row.quote_number} v${row.version}` : row.quote_number)
          : `Draft ${row.quote_id}`,
      }));

      // Optionally include items
      if (options.include_items) {
        for (const quote of data) {
          quote.quote_items = await QuoteItem.listByQuoteId(trx, context.tenant, quote.quote_id);
        }
      }

      return { data, total };
    });
  }

  async getById(id: string, context: ServiceContext, options?: { include_items?: boolean }): Promise<IQuote | null> {
    const { knex } = await this.getKnex();

    return withTransaction(knex, async (trx) => {
      return Quote.getById(trx, context.tenant, id);
    });
  }

  async create(data: CreateQuoteApi, context: ServiceContext): Promise<IQuote> {
    const { knex } = await this.getKnex();

    return withTransaction(knex, async (trx) => {
      const { items, ...quoteData } = createQuoteApiSchema.parse(data);
      if (!(await this.authorizeQuote(trx, context, 'create', { ...quoteData, created_by: context.userId })).allowed) {
        throw new ForbiddenError('Permission denied: Cannot create quote');
      }

      // DD-2/F-2: resolve currency when not explicitly provided. Precedence:
      // explicit input -> quote's client default -> tenant default
      // (default_billing_settings) -> 'USD'. We replicate resolveClientBillingCurrency()
      // with a direct, tenant-scoped read here rather than calling the withAuth
      // action (which would double-resolve auth/tenant and throws on multi-currency
      // contracts). Set explicitly because quotes.currency_code is NOT NULL DEFAULT 'USD'.
      let currencyCode = quoteData.currency_code;
      if (!currencyCode) {
        if (quoteData.client_id) {
          const client = await tenantDb(trx, context.tenant).table('clients')
            .where('client_id', quoteData.client_id)
            .select('default_currency_code')
            .first();
          currencyCode = client?.default_currency_code ?? undefined;
        }
        if (!currencyCode) {
          const billingSettings = await tenantDb(trx, context.tenant).table('default_billing_settings')
            .select('default_currency_code')
            .first();
          currencyCode = billingSettings?.default_currency_code ?? 'USD';
        }
      }

      const quote = await Quote.create(trx, context.tenant, {
        ...quoteData,
        currency_code: currencyCode ?? 'USD',
        subtotal: 0,
        discount_total: 0,
        tax: 0,
        total_amount: 0,
        created_by: context.userId,
        updated_by: context.userId,
      });

      if (items?.length) {
        for (let i = 0; i < items.length; i++) {
          // QuoteItem.create handles total_price/net_amount/tax_amount and recalculation internally
          await QuoteItem.create(trx, context.tenant, {
            ...items[i],
            billing_method: (items[i].billing_method as IQuoteItem['billing_method']) ?? null,
            service_item_kind: (items[i].service_item_kind as IQuoteItem['service_item_kind']) ?? null,
            is_selected: items[i].is_selected ?? true,
            quote_id: quote.quote_id,
            display_order: i + 1,
            created_by: context.userId,
            updated_by: context.userId,
          });
        }
      }

      return (await Quote.getById(trx, context.tenant, quote.quote_id))!;
    }).catch(throwQuoteApiError);
  }

  async update(id: string, data: UpdateQuoteApi, context: ServiceContext): Promise<IQuote> {
    // LEVERAGE: pattern crud-door-to-lifecycle — second instance after the bulk-invoice status fix; a generic update carrying a lifecycle field bypasses the command's permission.
    // `status` is not an update field. Lifecycle transitions are named commands that own their
    // permission, lock and audit row; letting a generic update carry `status` let a
    // `billing:update` user approve quotes without `quotes:approve` (alga-2026-0003002).
    // Checked before any DB access so it also holds for callers that bypass the schema.
    if ((data as { status?: unknown }).status !== undefined) {
      throw new BadRequestError(
        'Quote status is not editable; use a lifecycle command (submit-for-approval, approve, send, cancel)'
      );
    }

    const { knex } = await this.getKnex();

    // `items` is inherited from the create shape but `quotes` has no such
    // column, so letting it through produced a 500 from Postgres.
    const { items, ...updateData } = updateQuoteApiSchema.parse(data);
    if (items !== undefined) {
      throw new ValidationError('items cannot be updated via PUT; use the /quotes/{id}/items endpoints');
    }

    return withTransaction(knex, async (trx) => {
      await this.authorizeLockedQuote(trx, context, 'update', id);
      return Quote.update(trx, context.tenant, id, {
        ...updateData,
        updated_by: context.userId,
      } as Partial<IQuote>);
    }).catch(throwQuoteApiError);
  }

  async delete(id: string, context: ServiceContext): Promise<void> {
    const { knex } = await this.getKnex();

    const result = await withTransaction(knex, async (trx) => {
      await this.authorizeLockedQuote(trx, context, 'delete', id);
      return Quote.delete(trx, context.tenant, id);
    }).catch(throwQuoteApiError);

    if (!result.deleted) {
      const message = result.message || 'Quote cannot be deleted while dependent records exist';
      const metadata = {
        code: result.code,
        dependencies: result.dependencies,
        alternatives: result.alternatives,
      };

      const resultCode = result.code as typeof result.code | 'NOT_FOUND_OR_ALREADY_DELETED';
      if (resultCode === 'NOT_FOUND' || resultCode === 'NOT_FOUND_OR_ALREADY_DELETED') {
        throw new NotFoundError(message);
      }

      throw new ConflictError(message, metadata);
    }
  }

  // ============================================================================
  // Quote Items
  // ============================================================================

  async listItems(quoteId: string, context: ServiceContext): Promise<IQuoteItem[]> {
    const { knex } = await this.getKnex();

    return withTransaction(knex, async (trx) => {
      return QuoteItem.listByQuoteId(trx, context.tenant, quoteId);
    });
  }

  async addItem(quoteId: string, data: CreateQuoteItemApi, context: ServiceContext): Promise<IQuoteItem> {
    const { knex } = await this.getKnex();

    return withTransaction(knex, async (trx) => {
      await this.authorizeLockedQuote(trx, context, 'update', quoteId);

      // QuoteItem.create handles display_order, totals, and recalculation internally
      const item = await QuoteItem.create(trx, context.tenant, {
        ...data,
        billing_method: (data.billing_method as IQuoteItem['billing_method']) ?? null,
        service_item_kind: (data.service_item_kind as IQuoteItem['service_item_kind']) ?? null,
        is_selected: data.is_selected ?? true,
        quote_id: quoteId,
        created_by: context.userId,
        updated_by: context.userId,
      });

      return item;
    }).catch(throwQuoteApiError);
  }

  async updateItem(quoteId: string, itemId: string, data: UpdateQuoteItemApi, context: ServiceContext): Promise<IQuoteItem> {
    const { knex } = await this.getKnex();

    return withTransaction(knex, async (trx) => {
      await this.authorizeLockedQuote(trx, context, 'update', quoteId);
      const item = await tenantDb(trx, context.tenant).table('quote_items')
        .where('quote_item_id', itemId)
        .first<{ quote_id: string }>('quote_id');

      if (!item || item.quote_id !== quoteId) {
        throw new NotFoundError('Quote item not found');
      }


      // QuoteItem.update handles recalculation internally
      return QuoteItem.update(trx, context.tenant, itemId, {
        ...data,
        updated_by: context.userId,
      } as Partial<IQuoteItem>);
    }).catch(throwQuoteApiError);
  }

  async removeItem(quoteId: string, itemId: string, context: ServiceContext): Promise<void> {
    const { knex } = await this.getKnex();

    await withTransaction(knex, async (trx) => {
      await this.authorizeLockedQuote(trx, context, 'update', quoteId);
      const item = await tenantDb(trx, context.tenant).table('quote_items')
        .where('quote_item_id', itemId)
        .first<{ quote_id: string }>('quote_id');

      if (!item || item.quote_id !== quoteId) {
        throw new NotFoundError('Quote item not found');
      }

      // QuoteItem.delete handles reordering and recalculation internally
      await QuoteItem.delete(trx, context.tenant, itemId);
    }).catch(throwQuoteApiError);
  }

  async reorderItems(quoteId: string, itemIds: string[], context: ServiceContext): Promise<IQuoteItem[]> {
    const { knex } = await this.getKnex();

    return withTransaction(knex, async (trx) => {
      await this.authorizeLockedQuote(trx, context, 'update', quoteId);
      return QuoteItem.reorder(trx, context.tenant, quoteId, itemIds);
    }).catch(throwQuoteApiError);
  }

  // ============================================================================
  // Lifecycle / Workflow
  // ============================================================================

  private async authorizeQuote(trx: Knex.Transaction, context: ServiceContext, action: Exclude<QuoteAction, 'read'>, quote: Partial<IQuote>) {
    if (!context.user) throw new ForbiddenError('Permission denied for quote action');
    const requestCache = new RequestLocalAuthorizationCache();
    const subject = await resolveAuthorizationSubject(trx, {
      tenant: context.tenant, user: context.user, apiKeyId: context.apiKeyId, requestCache,
    });
    return createQuoteActionAuthorizer(trx, subject,
      (resource, permission) => hasApiContextPermission(context, resource, permission, trx), requestCache)(action, quote);
  }

  private async authorizeLockedQuote(
    trx: Knex.Transaction, context: ServiceContext, action: Exclude<QuoteAction, 'read'>, quoteId: string,
  ) {
    const { quote } = await lockQuoteCommand(trx, context.tenant, quoteId, action,
      (conn, command, record) => this.authorizeQuote(conn, context, command, record));
    return quote;
  }

  private async command(
    quoteId: string, context: ServiceContext,
    command: Parameters<typeof runQuoteLifecycleCommand>[1]['command'],
    reason?: string,
  ): Promise<IQuote> {
    const { knex } = await this.getKnex();
    const { tenant, userId } = context;
    const result = await runQuoteLifecycleCommand(knex, {
      command, tenant, quoteId, actorUserId: userId, write: Quote.update,
      authorize: (trx, action, quote) => this.authorizeQuote(trx, context, action, quote),
      approvalRequired: async (trx) => (await getQuoteApprovalWorkflowSettings(trx, tenant)).approvalRequired,
      beforeTransition: command === 'send' ? (trx) => generatePendingQuoteImagePreviews(trx, tenant, quoteId) : undefined,
      recordEffects: async (trx, before, after, selfApproved) => {
        if (command === 'send') await onQuoteSent(trx, after);
        const performed_by = userId;
        const common = { quote_id: quoteId, performed_by };
        if (command === 'approve') await QuoteActivity.create(trx, tenant, {
          ...common, activity_type: QUOTE_ACTIVITY_TYPES.approved, description: 'Quote approved',
          metadata: { comment: null, ...(selfApproved ? SELF_APPROVAL_AUDIT_METADATA : {}) },
        });
        if (command === 'requestChanges') await QuoteActivity.create(trx, tenant, {
          ...common, ...buildApprovalChangesRequestedActivity(reason ?? ''),
        });
        if (command === 'cancel') await QuoteActivity.create(trx, tenant, {
          ...common, activity_type: QUOTE_ACTIVITY_TYPES.cancelled,
          description: reason ? `Quote cancelled: ${reason}` : 'Quote cancelled',
          metadata: { reason: reason ?? null, previous_status: before.status },
        });
        if (command === 'remind') await QuoteActivity.create(trx, tenant, {
          ...common, activity_type: 'reminder_sent', description: 'Quote reminder sent', metadata: {},
        });
      },
    }).catch(throwQuoteApiError);
    return result.quote;
  }

  submitForApproval(quoteId: string, context: ServiceContext) {
    return this.command(quoteId, context, 'submit');
  }

  archive(quoteId: string, context: ServiceContext) {
    return this.command(quoteId, context, 'archive');
  }

  approve(quoteId: string, context: ServiceContext) {
    return this.command(quoteId, context, 'approve');
  }

  requestChanges(quoteId: string, reason: string, context: ServiceContext) {
    return this.command(quoteId, context, 'requestChanges', reason);
  }

  send(quoteId: string, _data: SendQuoteApi, context: ServiceContext) {
    return this.command(quoteId, context, 'send');
  }

  resend(quoteId: string, _data: SendQuoteApi, context: ServiceContext) {
    return this.command(quoteId, context, 'resend');
  }

  cancel(quoteId: string, reason: string | undefined, context: ServiceContext) {
    return this.command(quoteId, context, 'cancel', reason);
  }

  sendReminder(quoteId: string, context: ServiceContext) {
    return this.command(quoteId, context, 'remind');
  }

  // ============================================================================
  // Conversion
  // ============================================================================

  async getConversionPreview(quoteId: string, context: ServiceContext): Promise<QuoteConversionPreview> {
    const { knex } = await this.getKnex();

    return withTransaction(knex, async (trx) => {
      const quote = await Quote.getById(trx, context.tenant, quoteId);
      if (!quote) throw new NotFoundError('Quote not found');
      return buildQuoteConversionPreview(quote, trx, context.tenant);
    });
  }

  async convert(
    quoteId: string,
    data: ConvertQuoteApi,
    context: ServiceContext
  ): Promise<{ contract_id?: string; invoice_id?: string; sales_order_id?: string; so_number?: string | null }> {
    const { knex } = await this.getKnex();

    return withTransaction(knex, async (trx) => {
      await this.authorizeLockedQuote(trx, context, 'convert', quoteId);
      switch (data.conversion_type) {
        case 'contract': {
          const result = await convertQuoteToDraftContract(trx, context.tenant, quoteId, context.userId);
          return { contract_id: result.contract.contract_id };
        }
        case 'invoice': {
          const result = await convertQuoteToDraftInvoice(trx, context.tenant, quoteId, context.userId);
          return { invoice_id: result.invoice.invoice_id };
        }
        case 'both': {
          const result = await convertQuoteToDraftContractAndInvoice(trx, context.tenant, quoteId, context.userId);
          return { contract_id: result.contract.contract_id, invoice_id: result.invoice.invoice_id };
        }
        case 'sales_order': {
          const result = await convertQuoteToDraftSalesOrder(trx, context.tenant, quoteId, context.userId);
          return { sales_order_id: result.salesOrder.so_id, so_number: result.salesOrder.so_number ?? null };
        }
      }
    }).catch(throwQuoteApiError);
  }

  /** A quote already ordered in an outside tool: accept, convert, win. Commits step by step, so no transaction here. */
  async importOrdered(
    data: OrderedQuoteImportInput,
    context: ServiceContext,
    authorizer: OrderedQuoteImportAuthorizer
  ): Promise<OrderedQuoteImportResult> {
    const { knex } = await this.getKnex();
    const includeStockCounts = await hasApiContextPermission(context, 'inventory', 'read', knex);

    return importOrderedQuote(
      { tenant: context.tenant, actingUserId: context.userId, authorizer, knex, includeStockCounts },
      data
    ).catch(throwOrderedQuoteImportError);
  }

  // ============================================================================
  // Versioning
  // ============================================================================

  async createRevision(quoteId: string, context: ServiceContext): Promise<IQuote> {
    const { knex } = await this.getKnex();

    return withTransaction(knex, async (trx) => {
      await this.authorizeLockedQuote(trx, context, 'update', quoteId);
      return Quote.createRevision(trx, context.tenant, quoteId, context.userId);
    }).catch(throwQuoteApiError);
  }

  async listVersions(quoteId: string, context: ServiceContext): Promise<IQuote[]> {
    const { knex } = await this.getKnex();

    return withTransaction(knex, async (trx) => {
      return Quote.listVersions(trx, context.tenant, quoteId);
    });
  }

  // ============================================================================
  // Activities
  // ============================================================================

  async listActivities(quoteId: string, context: ServiceContext): Promise<any[]> {
    const { knex } = await this.getKnex();

    return withTransaction(knex, async (trx) => {
      return QuoteActivity.listByQuoteId(trx, context.tenant, quoteId);
    });
  }
}
