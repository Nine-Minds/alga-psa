/**
 * KB Article Service
 * Business logic for knowledge base article API operations
 */

import { visibilityAudienceColumns } from '@alga-psa/shared/lib/documentCreationAudience';
import { randomUUID } from 'crypto';
import { BaseService, ServiceContext, ListResult, tenantDb, withTransaction } from '@alga-psa/db';
import type { Knex } from 'knex';
import { sameCategoryOrStandardCopy } from '@alga-psa/shared/lib/ticketQuery/ticketQuerySchema';
import {
  buildKbArticleContentFromTicket,
  syncKbArticleClientVisibility,
} from '@alga-psa/shared/models/kbArticleModel';
import {
  KbImportParseTimeoutError,
  markdownToBlocks,
  type BlockNoteBlock,
} from '@alga-psa/jobs/handler-utils/kbImportBlocks';
import { ListOptions } from '../controllers/types';
import { ConflictError, ForbiddenError, NotFoundError, ValidationError } from '../middleware/apiMiddleware';
import {
  canMutateKnowledgeBaseArticles,
  resolveKnowledgeBaseReadScope,
} from '@alga-psa/authorization/knowledgeBaseReadAuthorization';
import {
  kbArticleClientScopeViolation,
  loadKbArticleClientIds,
} from '@alga-psa/authorization/knowledgeBaseClientScope';
import { replaceKbArticleClients } from '@alga-psa/shared/models/kbArticleModel';
import type { CreateKbArticleData, UpdateKbArticleData, UpdateKbArticleContentData } from '../schemas/kbArticle';

const KB_ARTICLE_SELECT_COLUMNS = [
  'article_id',
  'tenant',
  'document_id',
  'slug',
  'article_type',
  'audience',
  'status',
  'next_review_due',
  'review_cycle_days',
  'last_reviewed_at',
  'last_reviewed_by',
  'view_count',
  'helpful_count',
  'not_helpful_count',
  'category_id',
  'client_scope',
  'created_at',
  'updated_at',
  'created_by',
  'updated_by',
  'published_at',
  'published_by',
] as const;

function generateSlug(title: string): string {
  return title
    .toLowerCase()
    .replace(/[^a-z0-9\s-]/g, '')
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .substring(0, 100);
}

/**
 * Extract readable text from BlockNote JSON blocks.
 */
export function blocksToText(blocks: BlockNoteBlock[]): string {
  const lines: string[] = [];

  for (const block of blocks) {
    // Table blocks carry a tableContent object rather than an inline array.
    const text = (Array.isArray(block.content) ? block.content : [])
      .filter((c: any) => c.type === 'text')
      .map((c: any) => c.text)
      .join('');

    switch (block.type) {
      case 'heading':
        lines.push(`${'#'.repeat(block.props?.level || 1)} ${text}`);
        break;
      case 'bulletListItem':
        lines.push(`- ${text}`);
        break;
      case 'numberedListItem':
        lines.push(`1. ${text}`);
        break;
      case 'codeBlock':
        lines.push(`\`\`\`${block.props?.language || ''}`);
        lines.push(text);
        lines.push('```');
        break;
      case 'image': {
        const url = block.props?.url || block.props?.src;
        if (url) lines.push(`![${block.props?.caption || ''}](${url})`);
        break;
      }
      default:
        if (text) lines.push(text);
        break;
    }

    if (block.children && block.children.length > 0) {
      lines.push(blocksToText(block.children));
    }
  }

  return lines.join('\n');
}

function parseApiBlockNoteContent(content: string): BlockNoteBlock[] {
  try {
    return JSON.parse(content);
  } catch {
    throw new ValidationError('Invalid BlockNote content', [
      { path: ['content'], message: 'content must be valid JSON when format is blocknote' },
    ]);
  }
}

/**
 * REST callers submit article bodies of arbitrary size on the request path, so
 * the conversion is bounded: without a cap a pathological document pins the
 * event loop for minutes and the pod fails its probes. Shares the KB import's
 * parser so the same markdown yields the same blocks whether it arrives through
 * the API or the import dialog.
 */
const API_MARKDOWN_PARSE_BUDGET_MS = 5_000;

function convertApiMarkdown(content: string): BlockNoteBlock[] {
  try {
    return markdownToBlocks(content, { maxDurationMs: API_MARKDOWN_PARSE_BUDGET_MS });
  } catch (error) {
    if (error instanceof KbImportParseTimeoutError) {
      throw new ValidationError('Content is too large or complex to convert', [
        { path: ['content'], message: 'content could not be converted within the time limit' },
      ]);
    }
    throw error;
  }
}

// LEVERAGE: pattern kb-action-vs-rest-service — this service re-implements every KB write (create, update, publish,
// archive) that kbArticleModel/kbArticleActions already implement; the model should be the single writer and both
// surfaces thin adapters.
/** The identity the kernel decides a request by: the user the transport loaded, else the id it authenticated. */
const subjectOf = (context: ServiceContext) => context.user ?? { user_id: context.userId, user_type: 'internal' };

export class KbArticleService extends BaseService<any> {
  /** Narrow a query over `kb_articles` (as `alias`) to the articles the caller may read. No clause for an unnarrowed caller. */
  private async applyReadScope(knex: Knex, context: ServiceContext, query: Knex.QueryBuilder, alias: string): Promise<void> {
    (await resolveKnowledgeBaseReadScope(knex, context.tenant, subjectOf(context)))?.apply(query, alias);
  }

  /** Refuses a write by a subject whose rules do not let them change articles (a co-managed seat technician). */
  private async assertMayWrite(knex: Knex, context: ServiceContext, action: 'create' | 'update' | 'delete'): Promise<void> {
    if (!(await canMutateKnowledgeBaseArticles(knex, context.tenant, subjectOf(context), action))) {
      throw new ForbiddenError('Permission denied: Cannot change knowledge base articles');
    }
  }

  /**
   * Runs a KB write in one transaction. Callers lock the kb_articles row with
   * forUpdate() before changing status/audience, then re-derive visibility.
   */
  private async withArticleWrite<T>(
    context: ServiceContext,
    work: (trx: Knex.Transaction, txContext: ServiceContext) => Promise<T>,
  ): Promise<T> {
    const db = await this.getDbForContext(context);
    return withTransaction(db, async (trx) => {
      await this.assertMayWrite(trx, context, 'update');
      return work(trx, { ...context, db: trx });
    });
  }

  constructor() {
    super({
      tableName: 'kb_articles',
      primaryKey: 'article_id',
      tenantColumn: 'tenant',
      searchableFields: ['slug'],
      defaultSort: 'created_at',
      defaultOrder: 'desc',
    });
  }

  async list(options: ListOptions, context: ServiceContext): Promise<ListResult<any>> {
    const { knex } = await this.getKnex();
    const {
      page = 1,
      limit = 25,
      filters = {},
      sort,
      order,
    } = options;

    const db = tenantDb(knex, context.tenant);
    let dataQuery = db.table('kb_articles as ka')
      .select([
        ...KB_ARTICLE_SELECT_COLUMNS.map((col) => `ka.${col}`),
        'd.document_name',
      ]);
    db.tenantJoin(dataQuery, 'documents as d', 'd.document_id', 'ka.document_id', { type: 'left' });
    await this.applyReadScope(knex, context, dataQuery, 'ka');

    let countQuery = this.buildTenantScopedQuery(knex, context);
    // The count query is over the bare table, so its audience column is `kb_articles.audience`.
    await this.applyReadScope(knex, context, countQuery, 'kb_articles');

    // Apply filters
    if (filters.status) {
      dataQuery = dataQuery.where('ka.status', filters.status);
      countQuery = countQuery.where('status', filters.status);
    }
    if (filters.audience) {
      dataQuery = dataQuery.where('ka.audience', filters.audience);
      countQuery = countQuery.where('audience', filters.audience);
    }
    if (filters.article_type) {
      dataQuery = dataQuery.where('ka.article_type', filters.article_type);
      countQuery = countQuery.where('article_type', filters.article_type);
    }
    if (filters.category_id) {
      const dataCategory = sameCategoryOrStandardCopy('ka', 'category_id', [filters.category_id], context.tenant);
      const countCategory = sameCategoryOrStandardCopy('kb_articles', 'category_id', [filters.category_id], context.tenant);
      dataQuery = dataQuery.whereRaw(dataCategory.sql, dataCategory.bindings);
      countQuery = countQuery.whereRaw(countCategory.sql, countCategory.bindings);
    }
    if (filters.client_id) {
      // Only the articles restricted to that client; an unrestricted article is not "that client's".
      const clientId = filters.client_id;
      const restrictedTo = (idRef: string) =>
        db.table('kb_article_clients as kac')
          .select(knex.raw('1'))
          .whereRaw('kac.article_id = ??', [idRef])
          .where('kac.client_id', clientId);
      dataQuery = dataQuery.whereExists(restrictedTo('ka.article_id')).andWhere('ka.client_scope', 'restricted');
      countQuery = countQuery
        .whereExists(restrictedTo('kb_articles.article_id'))
        .andWhere('client_scope', 'restricted');
    }
    if (filters.search) {
      const term = `%${filters.search}%`;
      dataQuery = dataQuery.where(function () {
        this.whereILike('d.document_name', term).orWhereILike('ka.slug', term);
      });
      countQuery = countQuery.whereExists(
        db.table('documents as d2')
          .select('*')
          .whereRaw('d2.document_id = kb_articles.document_id')
          .andWhere(function () {
            this.whereILike('d2.document_name', term);
          })
      );
    }

    // Sorting
    const sortField = sort || this.defaultSort;
    const sortOrder = order || this.defaultOrder;
    dataQuery = dataQuery.orderBy(`ka.${sortField}`, sortOrder);

    // Pagination
    const offset = (page - 1) * limit;
    dataQuery = dataQuery.limit(limit).offset(offset);

    const [articles, [{ count }]] = await Promise.all([
      dataQuery,
      countQuery.count('* as count'),
    ]);

    return {
      data: articles,
      total: parseInt(count as string),
    };
  }

  async getById(id: string, context: ServiceContext): Promise<any | null> {
    const { knex } = await this.getKnex();

    const db = tenantDb(knex, context.tenant);
    const articleQuery = db.table('kb_articles as ka')
      .select([
        ...KB_ARTICLE_SELECT_COLUMNS.map((col) => `ka.${col}`),
        'd.document_name',
        'dbc.block_data',
      ]);
    db.tenantJoin(articleQuery, 'documents as d', 'd.document_id', 'ka.document_id', { type: 'left' });
    db.tenantJoin(articleQuery, 'document_block_content as dbc', 'dbc.document_id', 'ka.document_id', { type: 'left' });

    await this.applyReadScope(knex, context, articleQuery, 'ka');

    const article = await articleQuery
      .andWhere('ka.article_id', id)
      .first();

    if (!article) return null;
    const client_ids = article.client_scope === 'restricted'
      ? (await loadKbArticleClientIds(knex, context.tenant, [id])).get(id) ?? []
      : [];
    return { ...article, client_ids };
  }

  async create(data: CreateKbArticleData, context: ServiceContext): Promise<any> {
    const articleId = await this.withArticleWrite(context, (trx, txContext) =>
      this.createInTransaction(data, trx, txContext),
    );
    return this.getById(articleId, context);
  }

  /**
   * The restriction the write should store, validated. `undefined` means "leave it alone" (a PUT that
   * names neither field). The illegal pair (`public` + `restricted`) and a client id outside the tenant
   * are refused rather than stored: a stale id in a restricted list is an article nobody can read.
   * Same rule as the server actions — `kbArticleClientScopeViolation` is shared.
   */
  private async resolveClientRestriction(
    knex: Knex | Knex.Transaction,
    context: ServiceContext,
    audience: string | null | undefined,
    data: { client_scope?: string; client_ids?: string[] },
  ): Promise<{ clientScope: 'all' | 'restricted'; clientIds: string[] } | undefined> {
    if (data.client_scope === undefined && data.client_ids === undefined) return undefined;
    const clientScope = (data.client_scope ?? 'restricted') as 'all' | 'restricted';

    const violation = kbArticleClientScopeViolation(audience, clientScope);
    if (violation) throw new ValidationError(violation);

    if (clientScope === 'all') return { clientScope, clientIds: [] };

    const requested = [...new Set((data.client_ids ?? []).filter(Boolean))];
    if (requested.length > 0) {
      const rows = await tenantDb(knex, context.tenant).table('clients')
        .whereIn('client_id', requested)
        .select<Array<{ client_id: string }>>('client_id');
      if (rows.length !== requested.length) {
        throw new ValidationError('One or more selected clients do not belong to this tenant.');
      }
    }
    return { clientScope, clientIds: requested };
  }

  private async createInTransaction(
    data: CreateKbArticleData,
    knex: Knex.Transaction,
    context: ServiceContext,
  ): Promise<string> {
    const db = tenantDb(knex, context.tenant);

    if (!data.title?.trim()) {
      throw new ValidationError('Title is required');
    }

    let slug = data.slug?.trim() || generateSlug(data.title);
    const articleType = data.article_type || 'how_to';
    const audience = data.audience || 'internal';

    // Ensure slug uniqueness
    const existingSlug = await this.buildTenantScopedQuery(knex, context).where('slug', slug).first();
    if (existingSlug) {
      if (data.slug?.trim()) {
        throw new ConflictError('An article with this slug already exists');
      }
      let suffix = 2;
      while (true) {
        const candidate = `${slug}-${suffix}`;
        const collision = await this.buildTenantScopedQuery(knex, context).where('slug', candidate).first();
        if (!collision) {
          slug = candidate;
          break;
        }
        suffix++;
      }
    }

    // Create underlying document
    const documentId = randomUUID();
    const now = new Date();

    await db.table('documents').insert({
      tenant: context.tenant,
      document_id: documentId,
      document_name: data.title.trim(),
      user_id: context.userId,
      created_by: context.userId,
      order_number: 0,
      folder_path: '/Knowledge Base',
      // System writer: a KB document starts internal; syncKbArticleClientVisibility derives it on publish.
      ...visibilityAudienceColumns(false),
      entered_at: now,
      updated_at: now,
    });

    // Store block content if provided
    if (data.content) {
      let blocks: BlockNoteBlock[];
      if (data.content_format === 'blocknote') {
        blocks = parseApiBlockNoteContent(data.content);
      } else {
        blocks = convertApiMarkdown(data.content);
      }

      if (blocks.length > 0) {
        await db.table('document_block_content').insert({
          content_id: randomUUID(),
          document_id: documentId,
          tenant: context.tenant,
          block_data: JSON.stringify(blocks),
          created_at: now,
          updated_at: now,
        });
      }
    }

    // Create KB article record
    const articleId = randomUUID();
    const nextReviewDue = data.review_cycle_days
      ? new Date(Date.now() + data.review_cycle_days * 24 * 60 * 60 * 1000)
      : null;

    const restriction = await this.resolveClientRestriction(knex, context, audience, data);

    await db.table('kb_articles').insert({
      tenant: context.tenant,
      article_id: articleId,
      document_id: documentId,
      slug,
      article_type: articleType,
      audience,
      status: 'draft',
      client_scope: restriction?.clientScope ?? 'all',
      review_cycle_days: data.review_cycle_days || null,
      next_review_due: nextReviewDue,
      category_id: data.category_id || null,
      created_by: context.userId,
      updated_by: context.userId,
    });

    if (restriction) {
      await replaceKbArticleClients(knex, context.tenant, articleId, restriction.clientIds, context.userId);
    }

    return articleId;
  }

  async update(id: string, data: UpdateKbArticleData, context: ServiceContext): Promise<any> {
    await this.withArticleWrite(context, async (trx, txContext) => {
      const existing = await this.buildTenantScopedQuery(trx, txContext)
        .where('article_id', id)
        .forUpdate()
        .first();

      if (!existing) {
        throw new NotFoundError('Article not found');
      }

      const updates: Record<string, any> = {
        updated_at: trx.fn.now(),
        updated_by: context.userId,
      };

      if (data.title !== undefined) {
        await tenantDb(trx, context.tenant).table('documents')
          .where('document_id', existing.document_id)
          .update({ document_name: data.title.trim(), updated_at: trx.fn.now() });
      }

      if (data.slug !== undefined) {
        const newSlug = data.slug.trim();
        const collision = await this.buildTenantScopedQuery(trx, txContext)
          .where('slug', newSlug)
          .whereNot('article_id', id)
          .first();
        if (collision) {
          throw new ConflictError('An article with this slug already exists');
        }
        updates.slug = newSlug;
      }

      if (data.article_type !== undefined) updates.article_type = data.article_type;
      if (data.audience !== undefined) updates.audience = data.audience;
      if (data.category_id !== undefined) updates.category_id = data.category_id;
      if (data.status !== undefined) updates.status = data.status;

      if (data.review_cycle_days !== undefined) {
        updates.review_cycle_days = data.review_cycle_days;
        if (data.review_cycle_days) {
          updates.next_review_due = new Date(Date.now() + data.review_cycle_days * 24 * 60 * 60 * 1000);
        }
      }

      // Validated against the audience the article ENDS UP with, so one call cannot leave a public
      // article restricted — in either order.
      const restriction = await this.resolveClientRestriction(
        trx,
        txContext,
        data.audience ?? existing.audience,
        data,
      );
      if (restriction) {
        updates.client_scope = restriction.clientScope;
      } else if (data.audience === 'public' && existing.client_scope === 'restricted') {
        throw new ValidationError(kbArticleClientScopeViolation('public', 'restricted') as string);
      }

      await this.buildTenantScopedQuery(trx, txContext)
        .where('article_id', id)
        .update(updates);

      if (restriction) {
        await replaceKbArticleClients(trx, context.tenant, id, restriction.clientIds, context.userId);
      }

      await syncKbArticleClientVisibility(trx, context.tenant, {
        document_id: existing.document_id,
        status: updates.status ?? existing.status,
        audience: updates.audience ?? existing.audience,
      });
    });

    return this.getById(id, context);
  }

  async delete(id: string, context: ServiceContext): Promise<void> {
    const { knex } = await this.getKnex();
    await this.assertMayWrite(knex, context, 'delete');

    const article = await this.buildTenantScopedQuery(knex, context)
      .where('article_id', id)
      .first();

    if (!article) {
      throw new NotFoundError('Article not found');
    }

    // Delete article, then associated document
    await this.buildTenantScopedQuery(knex, context)
      .where('article_id', id)
      .del();

    await tenantDb(knex, context.tenant).table('document_block_content')
      .where('document_id', article.document_id)
      .del()
      .catch(() => {});

    await tenantDb(knex, context.tenant).table('documents')
      .where('document_id', article.document_id)
      .del()
      .catch(() => {});
  }

  async publish(id: string, context: ServiceContext): Promise<any> {
    await this.withArticleWrite(context, async (trx, txContext) => {
      const article = await this.buildTenantScopedQuery(trx, txContext)
        .where('article_id', id)
        .forUpdate()
        .first();

      if (!article) {
        throw new NotFoundError('Article not found');
      }

      const now = trx.fn.now();
      await this.buildTenantScopedQuery(trx, txContext)
        .where('article_id', id)
        .update({
          status: 'published',
          published_at: now,
          published_by: context.userId,
          updated_at: now,
          updated_by: context.userId,
        });

      // Visibility follows the article (an internal audience clears a stale true).
      await syncKbArticleClientVisibility(trx, context.tenant, {
        document_id: article.document_id,
        status: 'published',
        audience: article.audience,
      });
    });

    return this.getById(id, context);
  }

  async archive(id: string, context: ServiceContext): Promise<any> {
    await this.withArticleWrite(context, async (trx, txContext) => {
      const article = await this.buildTenantScopedQuery(trx, txContext)
        .where('article_id', id)
        .forUpdate()
        .first();

      if (!article) {
        throw new NotFoundError('Article not found');
      }

      await this.buildTenantScopedQuery(trx, txContext)
        .where('article_id', id)
        .update({
          status: 'archived',
          updated_at: trx.fn.now(),
          updated_by: context.userId,
        });

      await syncKbArticleClientVisibility(trx, context.tenant, {
        document_id: article.document_id,
        status: 'archived',
        audience: article.audience,
      });
    });

    return this.getById(id, context);
  }

  async getContent(id: string, context: ServiceContext): Promise<{ content: string; format: string } | null> {
    const { knex } = await this.getKnex();

    const db = tenantDb(knex, context.tenant);
    const articleQuery = db.table('kb_articles as ka')
      .select({ block_data: 'dbc.block_data' });
    db.tenantJoin(articleQuery, 'document_block_content as dbc', 'dbc.document_id', 'ka.document_id', { type: 'left' });
    await this.applyReadScope(knex, context, articleQuery, 'ka');

    const article = await articleQuery
      .andWhere('ka.article_id', id)
      .first();

    if (!article) {
      return null;
    }

    if (!article.block_data) {
      return { content: '', format: 'markdown' };
    }

    const blocks = typeof article.block_data === 'string'
      ? JSON.parse(article.block_data)
      : article.block_data;

    return {
      content: blocksToText(blocks),
      format: 'markdown',
    };
  }

  async updateContent(id: string, data: UpdateKbArticleContentData, context: ServiceContext): Promise<any> {
    const { knex } = await this.getKnex();
    await this.assertMayWrite(knex, context, 'update');

    const article = await this.buildTenantScopedQuery(knex, context)
      .where('article_id', id)
      .first();

    if (!article) {
      throw new NotFoundError('Article not found');
    }

    let blocks: BlockNoteBlock[];
    if (data.format === 'blocknote') {
      blocks = parseApiBlockNoteContent(data.content);
    } else {
      blocks = convertApiMarkdown(data.content);
    }

    const now = new Date();
    const existing = await tenantDb(knex, context.tenant).table('document_block_content')
      .where('document_id', article.document_id)
      .first();

    if (existing) {
      await tenantDb(knex, context.tenant).table('document_block_content')
        .where('document_id', article.document_id)
        .update({ block_data: JSON.stringify(blocks), updated_at: now });
    } else {
      await tenantDb(knex, context.tenant).table('document_block_content').insert({
        content_id: randomUUID(),
        document_id: article.document_id,
        tenant: context.tenant,
        block_data: JSON.stringify(blocks),
        created_at: now,
        updated_at: now,
      });
    }

    // Update article timestamp
    await this.buildTenantScopedQuery(knex, context)
      .where('article_id', id)
      .update({ updated_at: now, updated_by: context.userId });

    return this.getById(id, context);
  }

  async getCategories(context: ServiceContext): Promise<any[]> {
    const { knex } = await this.getKnex();

    return tenantDb(knex, context.tenant).table('standard_categories')
      .select('id', 'category_name', 'parent_category_uuid', 'display_order')
      .orderBy('display_order', 'asc')
      .orderBy('category_name', 'asc');
  }

  async getTemplates(context: ServiceContext, articleType?: string): Promise<any[]> {
    const { knex } = await this.getKnex();

    let query = tenantDb(knex, context.tenant).table('kb_article_templates');

    if (articleType) {
      query = query.where('article_type', articleType);
    }

    return query.orderBy('name', 'asc');
  }

  async createFromTicket(ticketId: string, context: ServiceContext): Promise<any> {
    const articleId = await this.withArticleWrite(context, async (trx, txContext) => {
      const ticket = await tenantDb(trx, context.tenant).table('tickets')
        .where('ticket_id', ticketId)
        .first();

      if (!ticket) {
        throw new NotFoundError('Ticket not found');
      }

      const blocks = buildKbArticleContentFromTicket(ticket);

      return this.createInTransaction({
        title: ticket.title || 'Untitled Article',
        article_type: 'troubleshooting',
        audience: 'internal',
        content: JSON.stringify(blocks),
        content_format: 'blocknote',
      }, trx, txContext);
    });

    return this.getById(articleId, context);
  }
}
