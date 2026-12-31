import { assertQuoteLifecycleTransition, recordQuoteLifecycleTransition, transitionQuoteStatus, type QuoteLifecycleOptions } from '@alga-psa/shared/lib/quotes/quoteLifecycleEvents';
import { isQuoteClientChange, releaseOldClientTaxAreas, reportTaxAreaChanges } from '@alga-psa/shared/lib/quotes/quoteClientChangeTax';
import { quoteLineImageOf, resolveQuoteLineImage } from '@alga-psa/shared/lib/quotes/quoteLineImages';
import type { Knex } from 'knex';
import { REVISABLE_QUOTE_STATUSES, type IQuote, type IQuoteItem, type IQuoteListItem, type IQuoteWithClient, type PaginatedResult, type QuoteStatus } from '@alga-psa/types';
import { tenantDb, withTransaction } from '@alga-psa/db';
import { SharedNumberingService } from '@shared/services/numberingService';
import { deleteEntityWithValidation } from '@alga-psa/core/server';
import QuoteItem from './quoteItem';
import QuoteActivity from './quoteActivity';
import { canTransitionQuoteStatus } from '../schemas/quoteSchemas';
import { recalculateQuoteFinancials } from '../services/quoteCalculationService';
import { prepareQuoteTermsForDb } from '../lib/quoteTermsContent';
import { revoke as revokeQuoteAccessLinks } from '../services/quoteAccessLinks';
import { releaseQuoteImageFiles } from '../services/quoteImageFiles';

function formatDisplayQuoteNumber(quote: Pick<IQuote, 'quote_number' | 'quote_id' | 'version'>): string {
  const baseNumber = quote.quote_number ?? `Draft ${quote.quote_id}`;
  return quote.version && quote.version > 1 ? `${baseNumber} v${quote.version}` : baseNumber;
}

export interface QuoteListOptions {
  page?: number;
  pageSize?: number;
  status?: QuoteStatus;
  client_id?: string;
  /** Free-text match on quote number, title, or client name. */
  search?: string;
  sortBy?: 'quote_date' | 'total_amount' | 'status' | 'created_at';
  sortOrder?: 'asc' | 'desc';
  is_template?: boolean;
}

function getTodayStartUTC(): Date {
  const now = new Date();
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
}

function isExpiredOnAccess(quote: Pick<IQuote, 'status' | 'valid_until'>): boolean {
  if (quote.status !== 'sent' || !quote.valid_until) {
    return false;
  }

  return new Date(quote.valid_until) < getTodayStartUTC();
}

function quoteTable<Row extends object = Record<string, unknown>>(
  conn: Knex | Knex.Transaction,
  tenant: string,
  tableExpression: string
): Knex.QueryBuilder<Row, Row[]> {
  return tenantDb(conn, tenant).table<Row>(tableExpression);
}

type QuoteWithClientRow = IQuoteWithClient;

// LEVERAGE: pattern quote-expire-on-read — billing and worker duplicate the same transition.
async function expireQuoteIfNeeded(
  knexOrTrx: Knex | Knex.Transaction,
  tenant: string,
  quote: IQuote | null
): Promise<IQuote | null> {
  if (!quote || !isExpiredOnAccess(quote)) {
    return quote;
  }

  const candidate = quote;
  return withTransaction(knexOrTrx, async (trx) => {
    const [expiredQuote] = await quoteTable<IQuote>(trx, tenant, 'quotes')
      .where({ quote_id: candidate.quote_id, status: 'sent' }).where('valid_until', '<', getTodayStartUTC().toISOString())
      .update({
        status: 'expired',
        expired_at: trx.fn.now(),
        updated_at: trx.fn.now()
      })
      .returning('*');

    if (!expiredQuote) {
      return (await quoteTable<IQuote>(trx, tenant, 'quotes').where({ quote_id: candidate.quote_id }).first()) ?? null;
    }

    // Same transaction as the status change: an expired quote must not stay reachable by link.
    await revokeQuoteAccessLinks(trx, tenant, { quoteId: candidate.quote_id }, 'cancelled');

    const activity = await QuoteActivity.create(trx, tenant, {
      quote_id: candidate.quote_id,
      activity_type: 'expired',
      description: 'Quote automatically expired on access',
      performed_by: null,
      metadata: { previous_status: candidate.status }
    });

    await recordQuoteLifecycleTransition(trx, tenant, candidate, expiredQuote as IQuote, activity, { actor: { actorType: 'SYSTEM' } });
    await revokeQuoteAccessLinks(trx, tenant, { quoteId: candidate.quote_id }, 'cancelled');
    return expiredQuote;
  });
}

async function mapQuoteRecord(
  knexOrTrx: Knex | Knex.Transaction,
  tenant: string,
  quote: IQuote | null
): Promise<IQuote | null> {
  const resolvedQuote = await expireQuoteIfNeeded(knexOrTrx, tenant, quote);
  if (!resolvedQuote) {
    return null;
  }

  resolvedQuote.quote_items = await QuoteItem.listByQuoteId(knexOrTrx, tenant, resolvedQuote.quote_id);
  resolvedQuote.quote_activities = await QuoteActivity.listByQuoteId(knexOrTrx, tenant, resolvedQuote.quote_id);
  return resolvedQuote;
}

const Quote = {
  transitionStatus: transitionQuoteStatus,
  async getById(
    knexOrTrx: Knex | Knex.Transaction,
    tenant: string,
    quoteId: string
  ): Promise<IQuote | null> {
    if (!tenant) {
      throw new Error('Tenant context is required for getting quote');
    }

    const quote = await quoteTable<IQuote>(knexOrTrx, tenant, 'quotes')
      .where({ quote_id: quoteId })
      .first();

    return mapQuoteRecord(knexOrTrx, tenant, quote ?? null);
  },

  async getByNumber(
    knexOrTrx: Knex | Knex.Transaction,
    tenant: string,
    quoteNumber: string
  ): Promise<IQuote | null> {
    if (!tenant) {
      throw new Error('Tenant context is required for getting quote by number');
    }

    const quote = await quoteTable<IQuote>(knexOrTrx, tenant, 'quotes')
      .where({ quote_number: quoteNumber })
      .orderBy('version', 'desc')
      .first();

    return mapQuoteRecord(knexOrTrx, tenant, quote ?? null);
  },

  async getByConvertedContractId(
    knexOrTrx: Knex | Knex.Transaction,
    tenant: string,
    contractId: string
  ): Promise<IQuote | null> {
    if (!tenant) {
      throw new Error('Tenant context is required for getting quote by converted contract');
    }

    const quote = await quoteTable<IQuote>(knexOrTrx, tenant, 'quotes')
      .where({ converted_contract_id: contractId })
      .first();

    return mapQuoteRecord(knexOrTrx, tenant, quote ?? null);
  },

  async getByConvertedInvoiceId(
    knexOrTrx: Knex | Knex.Transaction,
    tenant: string,
    invoiceId: string
  ): Promise<IQuote | null> {
    if (!tenant) {
      throw new Error('Tenant context is required for getting quote by converted invoice');
    }

    const quote = await quoteTable<IQuote>(knexOrTrx, tenant, 'quotes')
      .where({ converted_invoice_id: invoiceId })
      .first();

    return mapQuoteRecord(knexOrTrx, tenant, quote ?? null);
  },

  async listByTenant(
    knexOrTrx: Knex | Knex.Transaction,
    tenant: string,
    options: QuoteListOptions = {}
  ): Promise<PaginatedResult<IQuoteListItem>> {
    if (!tenant) {
      throw new Error('Tenant context is required for listing quotes');
    }

    const page = options.page ?? 1;
    const pageSize = Math.max(1, Math.min(options.pageSize ?? 25, 200));
    const allowedSortColumns = ['quote_date', 'total_amount', 'status', 'created_at'] as const;
    const sortBy = allowedSortColumns.includes(options.sortBy as any) ? options.sortBy! : 'quote_date';
    const sortOrder = options.sortOrder === 'asc' ? 'asc' : 'desc';

    const db = tenantDb(knexOrTrx, tenant);
    const baseQuery = db.table<QuoteWithClientRow>('quotes as q');
    db.tenantJoin(baseQuery, 'clients as c', 'q.client_id', 'c.client_id', { type: 'left' });
    baseQuery.where('q.is_template', options.is_template ?? false);

    if (options.status) {
      baseQuery.andWhere('q.status', options.status);
    }

    if (options.client_id) {
      baseQuery.andWhere('q.client_id', options.client_id);
    }

    const searchTerm = options.search?.trim();
    if (searchTerm) {
      const pattern = `%${searchTerm.replace(/[%_\\]/g, (match) => `\\${match}`)}%`;
      baseQuery.andWhere((builder) => {
        builder
          .whereILike('q.quote_number', pattern)
          .orWhereILike('q.title', pattern)
          .orWhereILike('c.client_name', pattern);
      });
    }

    const totalResult = await baseQuery.clone().count<{ count: string }>('q.quote_id as count').first();
    const total = Number(totalResult?.count ?? 0);
    const totalPages = Math.ceil(total / pageSize) || 1;

    const rows = (await baseQuery.clone()
      .select('q.*', 'c.client_name')
      .orderBy(`q.${sortBy}`, sortOrder)
      .limit(pageSize)
      .offset((page - 1) * pageSize)) as QuoteWithClientRow[];

    const data: IQuoteListItem[] = rows.map((row) => ({
      ...row,
      display_quote_number: formatDisplayQuoteNumber(row)
    }));

    return {
      data,
      total,
      page,
      pageSize,
      totalPages
    };
  },

  async listByClient(
    knexOrTrx: Knex | Knex.Transaction,
    tenant: string,
    clientId: string
  ): Promise<IQuoteWithClient[]> {
    if (!tenant) {
      throw new Error('Tenant context is required for listing client quotes');
    }

    const db = tenantDb(knexOrTrx, tenant);
    const query = db.table<QuoteWithClientRow>('quotes as q');
    db.tenantJoin(query, 'clients as c', 'q.client_id', 'c.client_id', { type: 'left' });
    const rows = (await query
      .where('q.client_id', clientId)
      .andWhere('q.is_template', false)
      .select('q.*', 'c.client_name')
      .orderBy('q.quote_date', 'desc')) as QuoteWithClientRow[];

    return rows;
  },

  async create(
    knexOrTrx: Knex | Knex.Transaction,
    tenant: string,
    quote: Omit<IQuote, 'quote_id' | 'tenant' | 'quote_number' | 'quote_items' | 'quote_activities' | 'created_at' | 'updated_at' | 'status' | 'version'> & Partial<Pick<IQuote, 'status' | 'version'>>
  ): Promise<IQuote> {
    if (!tenant) {
      throw new Error('Tenant context is required for creating quote');
    }

    const quoteNumber = quote.is_template
      ? null
      : await SharedNumberingService.getNextNumber('QUOTE', { knex: knexOrTrx, tenant });

    const [createdQuote] = await quoteTable<IQuote>(knexOrTrx, tenant, 'quotes')
      .insert({
        tenant,
        ...prepareQuoteTermsForDb(quote as Record<string, unknown>),
        quote_number: quoteNumber,
        status: quote.is_template ? null : (quote.status ?? 'draft'),
        version: quote.version ?? 1,
      })
      .returning('*');

    await QuoteActivity.create(knexOrTrx, tenant, {
      quote_id: createdQuote.quote_id,
      activity_type: 'created',
      description: quote.is_template ? 'Quote template created' : 'Quote created',
      performed_by: createdQuote.created_by ?? null,
      metadata: { is_template: createdQuote.is_template }
    });

    return createdQuote;
  },

  // LEVERAGE: pattern quote-update-dal — billing and worker share transition semantics but duplicate record persistence and recalculation.
  async update(
    knexOrTrx: Knex | Knex.Transaction,
    tenant: string,
    quoteId: string,
    updateData: Partial<IQuote>,
    options: QuoteLifecycleOptions = {}
  ): Promise<IQuote> {
    if (!tenant) throw new Error('Tenant context is required for updating quote');
    return withTransaction(knexOrTrx, async (trx) => {
      const existingQuote = await quoteTable<IQuote>(trx, tenant, 'quotes').where({ quote_id: quoteId }).forUpdate().first();
      if (!existingQuote) throw new Error(`Quote ${quoteId} not found in tenant ${tenant}`);
      if (updateData.status) assertQuoteLifecycleTransition(existingQuote as IQuote, updateData.status, options);
      const clientChanged = !existingQuote.is_template && isQuoteClientChange(existingQuote.client_id, updateData.client_id);
      // Refused before any write: a quote past draft keeps the client its figures were worked out for.
      if (clientChanged && existingQuote.status !== 'draft') {
        throw new Error('Quote content can only be edited in draft status');
      }
      const [updatedQuote] = await quoteTable<IQuote>(trx, tenant, 'quotes').where({ quote_id: quoteId })
        .update({ ...prepareQuoteTermsForDb(updateData as Record<string, unknown>), updated_at: trx.fn.now() }).returning('*');
      const changed = updateData.status && updateData.status !== existingQuote.status;
      // Cancelling/expiring a quote kills its access links in the same transaction.
      // accepted/rejected deliberately do NOT revoke (the read-only view stays available).
      if (changed && (updateData.status === 'cancelled' || updateData.status === 'expired')) {
        await revokeQuoteAccessLinks(trx, tenant, { quoteId }, 'cancelled');
      }
      const activity = await QuoteActivity.create(trx, tenant, {
        quote_id: quoteId, activity_type: changed ? 'status_changed' : 'updated',
        description: changed ? `Quote status changed from ${existingQuote.status} to ${updateData.status}` : 'Quote updated',
        performed_by: updateData.updated_by ?? null,
        metadata: changed ? { previous_status: existingQuote.status, next_status: updateData.status } : {},
      });
      const release = clientChanged
        ? await releaseOldClientTaxAreas(trx, tenant, {
          quoteId, oldClientId: existingQuote.client_id, newClientId: updatedQuote.client_id,
        })
        : null;
      if (!updatedQuote.is_template) await recalculateQuoteFinancials(trx, tenant, quoteId);
      let taxAreaChanges: IQuote['tax_area_changes'];
      if (release) {
        const resolved = await quoteTable<IQuoteItem>(trx, tenant, 'quote_items')
          .where({ quote_id: quoteId })
          .select('quote_item_id', 'tax_region');
        const regionById = new Map(resolved.map((item) => [item.quote_item_id, item.tax_region]));
        taxAreaChanges = reportTaxAreaChanges(release.plan, (id) => regionById.get(id));
        if (taxAreaChanges.changed.length || taxAreaChanges.kept.length || release.clearedLocations.length) {
          await QuoteActivity.create(trx, tenant, {
            quote_id: quoteId,
            activity_type: 'updated',
            description: 'Tax areas matched to the new client',
            performed_by: updateData.updated_by ?? null,
            metadata: {
              old_client_id: existingQuote.client_id ?? null,
              new_client_id: updatedQuote.client_id ?? null,
              tax_area_changes: taxAreaChanges,
              cleared_locations: release.clearedLocations,
            },
          });
        }
      }
      const finalQuote = (await quoteTable<IQuote>(trx, tenant, 'quotes').where({ quote_id: quoteId }).first() ?? updatedQuote) as IQuote;
      await recordQuoteLifecycleTransition(trx, tenant, existingQuote as IQuote, finalQuote, activity, options);
      if (changed && (finalQuote.status === 'cancelled' || finalQuote.status === 'expired')) {
        await revokeQuoteAccessLinks(trx, tenant, { quoteId }, 'cancelled');
      }
      return taxAreaChanges ? { ...finalQuote, tax_area_changes: taxAreaChanges } : finalQuote;
    });
  },

  /**
   * Status transition guarded by the expected current status. Locks the row, and
   * returns null (writing nothing) when the quote is no longer in `expectedStatus`,
   * so of several concurrent callers exactly one transitions it. On success it writes
   * the same `status_changed` activity, financial recalculation and lifecycle event
   * (`recordQuoteLifecycleTransition`) as `update`.
   */
  async updateIfStatus(
    knexOrTrx: Knex | Knex.Transaction,
    tenant: string,
    quoteId: string,
    expectedStatus: QuoteStatus,
    updateData: Partial<IQuote> & { status: QuoteStatus },
    options: QuoteLifecycleOptions = {}
  ): Promise<IQuote | null> {
    if (!tenant) throw new Error('Tenant context is required for updating quote');
    return withTransaction(knexOrTrx, async (trx) => {
      const existingQuote = await quoteTable<IQuote>(trx, tenant, 'quotes')
        .where({ quote_id: quoteId }).forUpdate().first();
      if (!existingQuote || existingQuote.is_template || existingQuote.status !== expectedStatus) {
        return null;
      }
      assertQuoteLifecycleTransition(existingQuote as IQuote, updateData.status, options);
      const [updatedQuote] = await quoteTable<IQuote>(trx, tenant, 'quotes')
        .where({ quote_id: quoteId, status: expectedStatus })
        .update({ ...prepareQuoteTermsForDb(updateData as Record<string, unknown>), updated_at: trx.fn.now() })
        .returning('*');
      if (!updatedQuote) return null;
      const activity = await QuoteActivity.create(trx, tenant, {
        quote_id: quoteId,
        activity_type: 'status_changed',
        description: `Quote status changed from ${expectedStatus} to ${updateData.status}`,
        performed_by: updateData.updated_by ?? null,
        metadata: { previous_status: expectedStatus, next_status: updateData.status },
      });
      if (updateData.status === 'cancelled' || updateData.status === 'expired') {
        await revokeQuoteAccessLinks(trx, tenant, { quoteId }, 'cancelled');
      }
      await recalculateQuoteFinancials(trx, tenant, quoteId);
      const finalQuote = (await quoteTable<IQuote>(trx, tenant, 'quotes').where({ quote_id: quoteId }).first() ?? updatedQuote) as IQuote;
      await recordQuoteLifecycleTransition(trx, tenant, existingQuote as IQuote, finalQuote, activity, options);
      return finalQuote;
    });
  },

  async delete(
    knexOrTrx: Knex,
    tenant: string,
    quoteId: string
  ) {
    if (!tenant) {
      throw new Error('Tenant context is required for deleting quote');
    }

    let imageFileIds: string[] = [];
    const result = await deleteEntityWithValidation('quote', quoteId, knexOrTrx, tenant, async (trx, tenantId) => {
      const db = tenantDb(trx, tenantId);
      imageFileIds = await db.table('quote_items')
        .where({ quote_id: quoteId })
        .whereNotNull('image_file_id')
        .pluck('image_file_id');
      // FK CASCADE doesn't reach quote_activities while it's a Citus-local table; delete explicitly.
      await db.table('quote_activities')
        .where({ quote_id: quoteId })
        .del();
      // Same for quote_access_links (distributed only when quotes is; see its migration).
      await db.table('quote_access_links')
        .where({ quote_id: quoteId })
        .del();
      await db.table('quotes')
        .where({ quote_id: quoteId })
        .del();
    });
    if (result.deleted) await releaseQuoteImageFiles(knexOrTrx, tenant, imageFileIds);
    return result;
  },

  async createRevision(
    knexOrTrx: Knex | Knex.Transaction,
    tenant: string,
    quoteId: string,
    performedBy?: string | null
  ): Promise<IQuote> {
    return withTransaction(knexOrTrx, async (trx) => {
      if (!tenant) {
        throw new Error('Tenant context is required for revising quote');
      }

      await quoteTable(trx, tenant, 'quotes').where({ quote_id: quoteId }).forUpdate().first();
      const sourceQuote = await Quote.getById(trx, tenant, quoteId);
      if (!sourceQuote) {
        throw new Error(`Quote ${quoteId} not found in tenant ${tenant}`);
      }

      if (sourceQuote.is_template) {
        throw new Error('Quote templates cannot be revised');
      }

      if (!sourceQuote.status || !REVISABLE_QUOTE_STATUSES.includes(sourceQuote.status)) {
        throw new Error('Only sent, rejected, expired, cancelled, or accepted quotes can be revised');
      }

      const rootQuoteId = sourceQuote.parent_quote_id ?? sourceQuote.quote_id;
      const versionRows = await quoteTable<IQuote>(trx, tenant, 'quotes')
        .where((builder) => {
          builder.where('quote_id', rootQuoteId).orWhere('parent_quote_id', rootQuoteId);
        })
        .select('version');

      const nextVersion = Math.max(sourceQuote.version, ...versionRows.map((row) => Number(row.version ?? 0))) + 1;

      const [revisedQuote] = await quoteTable<IQuote>(trx, tenant, 'quotes')
        .insert(prepareQuoteTermsForDb({
          tenant,
          client_id: sourceQuote.client_id ?? null,
          contact_id: sourceQuote.contact_id ?? null,
          title: sourceQuote.title,
          description: sourceQuote.description ?? null,
          quote_date: sourceQuote.quote_date ?? null,
          valid_until: sourceQuote.valid_until ?? null,
          status: 'draft',
          version: nextVersion,
          parent_quote_id: rootQuoteId,
          po_number: sourceQuote.po_number ?? null,
          recurring_section_title: sourceQuote.recurring_section_title?.trim() || null,
          onetime_section_title: sourceQuote.onetime_section_title?.trim() || null,
          subtotal: 0,
          discount_total: 0,
          tax: 0,
          total_amount: 0,
          currency_code: sourceQuote.currency_code,
          tax_source: sourceQuote.tax_source ?? 'internal',
          internal_notes: sourceQuote.internal_notes ?? null,
          client_notes: sourceQuote.client_notes ?? null,
          terms_and_conditions: sourceQuote.terms_and_conditions ?? null,
          terms_and_conditions_block: sourceQuote.terms_and_conditions_block ?? null,
          is_template: false,
          template_id: sourceQuote.template_id ?? null,
          quote_number: sourceQuote.quote_number,
          created_by: performedBy ?? sourceQuote.updated_by ?? sourceQuote.created_by ?? null,
          updated_by: performedBy ?? sourceQuote.updated_by ?? sourceQuote.created_by ?? null,
        }) as any)
        .returning('*');

      const sourceItems = sourceQuote.quote_items ?? [];
      const oldToNew = new Map<string, string>();
      const insertCopiedItem = async (item: IQuoteItem, appliesToItemId: string | null) => {
        const { quote_item_id: _quoteItemId, tenant: _itemTenant, created_at, updated_at, ...itemData } = item;
        const [created] = await quoteTable<IQuoteItem>(trx, tenant, 'quote_items')
          .insert({
            tenant,
            ...itemData,
            ...(item.image_document_id || item.image_file_id ? await resolveQuoteLineImage(trx, tenant, { copyOf: quoteLineImageOf(item) }) : {}),
            quote_id: revisedQuote.quote_id,
            applies_to_item_id: appliesToItemId,
          })
          .returning('quote_item_id');
        return created;
      };

      // Item-targeted discounts reference base items by id. Base rows are copied
      // first so their new ids can remap applies_to_item_id on the discount rows,
      // regardless of display order in the source quote.
      for (const item of sourceItems.filter((i) => !i.is_discount)) {
        const created = await insertCopiedItem(item, null);
        oldToNew.set(item.quote_item_id, created.quote_item_id);
      }
      for (const item of sourceItems.filter((i) => i.is_discount)) {
        // Preserve unmatched scope for removed targets: keep the original target
        // id when it was not among the copied base rows, so the copied discount
        // stays item-scoped and resolves to zero instead of broadening into a
        // whole-quote discount.
        const remapped = item.applies_to_item_id
          ? (oldToNew.get(item.applies_to_item_id) ?? item.applies_to_item_id)
          : null;
        await insertCopiedItem(item, remapped);
      }

      await revokeQuoteAccessLinks(trx, tenant, { quoteId: sourceQuote.quote_id }, 'superseded');

      await transitionQuoteStatus(trx, tenant, sourceQuote.quote_id, 'superseded', {
        system: true, reason: `Quote superseded by version ${nextVersion}`,
        activity: { activity_type: 'superseded', metadata: { next_version: nextVersion, revised_quote_id: revisedQuote.quote_id } },
        actor: performedBy ? { actorType: 'USER', actorUserId: performedBy } : { actorType: 'SYSTEM' },
        details: { supersededByQuoteId: revisedQuote.quote_id, nextVersion },
        patch: { updated_by: performedBy ?? null },
    });
      await revokeQuoteAccessLinks(trx, tenant, { quoteId: sourceQuote.quote_id }, 'superseded');

    await QuoteActivity.create(trx, tenant, {
      quote_id: revisedQuote.quote_id,
      activity_type: 'created_revision',
      description: `Quote revision created from version ${sourceQuote.version}`,
      performed_by: performedBy ?? null,
      metadata: { source_quote_id: sourceQuote.quote_id, source_version: sourceQuote.version }
    });

    await recalculateQuoteFinancials(trx, tenant, revisedQuote.quote_id);

    return await Quote.getById(trx, tenant, revisedQuote.quote_id) as IQuote;
    });
  },

  async listVersions(
    knexOrTrx: Knex | Knex.Transaction,
    tenant: string,
    quoteId: string
  ): Promise<IQuote[]> {
    if (!tenant) {
      throw new Error('Tenant context is required for listing quote versions');
    }

    const sourceQuote = await quoteTable<IQuote>(knexOrTrx, tenant, 'quotes')
      .where({ quote_id: quoteId })
      .first();

    if (!sourceQuote) {
      throw new Error(`Quote ${quoteId} not found in tenant ${tenant}`);
    }

    const rootQuoteId = sourceQuote.parent_quote_id ?? sourceQuote.quote_id;
    const versions = await quoteTable<IQuote>(knexOrTrx, tenant, 'quotes')
      .where((builder) => {
        builder.where('quote_id', rootQuoteId).orWhere('parent_quote_id', rootQuoteId);
      })
      .orderBy('version', 'asc');

    return Promise.all(versions.map((version) => mapQuoteRecord(knexOrTrx, tenant, version))) as Promise<IQuote[]>;
  }
};

export default Quote;
