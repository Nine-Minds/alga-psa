'use server';

import { sameCategoryOrStandardCopy } from '@alga-psa/shared/lib/ticketQuery/ticketQuerySchema';
import { randomUUID } from 'crypto';
import { canReadKnowledgeBase } from '@alga-psa/auth/lib/knowledgeBasePermissions';
import { withAuth, hasPermission } from '@alga-psa/auth';
import { createTenantKnex, tenantDb, withTransaction } from '@alga-psa/db';
import type { TenantTable } from '@alga-psa/db';
import { Knex } from 'knex';
import { canMutateKnowledgeBaseArticles, resolveKnowledgeBaseReadScope } from '@alga-psa/authorization/knowledgeBaseReadAuthorization';
import {
  isKbArticleClientScope,
  kbArticleClientScopeViolation,
  type KbArticleClientScope,
} from '@alga-psa/authorization/knowledgeBaseClientScope';
import { permissionError } from '@alga-psa/ui/lib/errorHandling';
import type { ActionPermissionError } from '@alga-psa/ui/lib/errorHandling';
import { publishEvent } from '@alga-psa/event-bus/publishers';
import { enqueueImmediateJob } from '@alga-psa/core';
import {
  KB_IMPORT_ALLOWED_EXTENSIONS,
  KB_IMPORT_MAX_FILES,
  KB_IMPORT_MAX_FILE_BYTES,
  KB_IMPORT_MAX_TOTAL_BYTES,
} from '../lib/kbImportLimits';
import {
  KB_ARTICLE_SELECT_COLUMNS,
  buildKbArticleContentFromTicket,
  createKbArticle,
  generateKbArticleSlug as generateSlug,
  publishKbArticleCreated,
  replaceKbArticleClients,
  syncKbArticleClientVisibility,
} from '@alga-psa/shared/models/kbArticleModel';
import { isDocumentFieldRedacted } from '@shared/lib/documentAuthorization';
import { loadAuthorizedDocumentById } from '@shared/lib/documentAccess';
import { resolveMeetingDocumentBrowserActor } from '@alga-psa/auth/lib/meetingDocumentActor';
import { standardCategoryFilterOptions } from '@alga-psa/shared/lib/tickets/standardCategoryFilterOptions';
import type {
  ArticleAudience,
  ArticleStatus,
  ArticleType,
  IKBArticle,
  IKBArticlePermissions,
  IKBArticleReviewer,
  IKBArticleTemplate,
  IKBArticleWithDocument,
  IKnowledgeBasePermissions,
  ITag,
  ReviewStatus,
} from '@alga-psa/types';

export type {
  ArticleAudience,
  ArticleStatus,
  ArticleType,
  IKBArticle,
  IKBArticleReviewer,
  IKBArticleTemplate,
  IKBArticleWithDocument,
  ReviewStatus,
} from '@alga-psa/types';

export interface ICreateArticleInput {
  title: string;
  slug?: string;
  articleType?: ArticleType;
  audience?: ArticleAudience;
  categoryId?: string;
  reviewCycleDays?: number;
  content?: any; // BlockNote JSON
  /** `all` (the default) or `restricted` to `clientIds`. */
  clientScope?: KbArticleClientScope;
  clientIds?: string[];
}

export interface IUpdateArticleInput {
  title?: string;
  slug?: string;
  articleType?: ArticleType;
  audience?: ArticleAudience;
  categoryId?: string | null;
  reviewCycleDays?: number | null;
  status?: ArticleStatus;
  /** `all` or `restricted`. Omitted leaves the stored restriction alone. */
  clientScope?: KbArticleClientScope;
  /** The restricted article's clients. Omitted leaves them alone. */
  clientIds?: string[];
}

export interface IArticleFilters {
  status?: ArticleStatus;
  audience?: ArticleAudience;
  articleType?: ArticleType;
  categoryId?: string;
  search?: string;
  tagIds?: string[];
  tags?: string[];
  /** Only articles restricted to this client. */
  clientId?: string;
}

export interface IKBArticleCategory {
  id: string;
  name: string;
  /** Other board copies represented by this option; stored article ids stay unchanged. */
  aliasIds?: string[];
}

function tenantScopedTable<T extends string>(conn: Knex | Knex.Transaction, table: T, tenant: string): TenantTable<T>;
function tenantScopedTable(conn: Knex | Knex.Transaction, table: string, tenant: string, alias: string): Knex.QueryBuilder;
function tenantScopedTable(
  conn: Knex | Knex.Transaction,
  table: string,
  tenant: string,
  alias?: string,
): Knex.QueryBuilder {
  return tenantDb(conn, tenant).table(alias ? `${table} as ${alias}` : table);
}

/**
 * Narrows a query over `kb_articles` to the articles the user may read (the kernel's `knowledge_base_article:read`
 * rules: a co-managed seat technician sees `client` and `public` articles only). Adds nothing for a user the
 * rules do not narrow, and no statement at all for a user row that is known not to be a seat reader.
 */
async function applyKbArticleReadScope(
  knex: Knex,
  tenant: string,
  user: Parameters<typeof resolveKnowledgeBaseReadScope>[2],
  query: Knex.QueryBuilder,
  articleAlias: string = 'ka'
): Promise<void> {
  const scope = await resolveKnowledgeBaseReadScope(knex, tenant, user);
  scope?.apply(query, articleAlias);
}

/** Document RBAC for the write, and the kernel's say on whether this subject may write articles at all. */
async function canWriteKbArticles(
  user: Parameters<typeof resolveKnowledgeBaseReadScope>[2] & Parameters<typeof hasPermission>[0],
  tenant: string,
  action: 'create' | 'update' | 'delete'
): Promise<boolean> {
  if (!(await hasPermission(user, 'document', action))) return false;
  const { knex } = await createTenantKnex();
  return canMutateKnowledgeBaseArticles(knex, tenant, user, action);
}

/**
 * What the user may do with this article, from the checks the writes themselves make: the screen shows an
 * action only when it would be accepted. Editing also needs the article's document, by the same rule that hands
 * out the live-editing credential (`getDocumentRoomToken`).
 */
async function resolveKbArticlePermissions(
  knex: Knex,
  tenant: string,
  user: Parameters<typeof canWriteKbArticles>[0] & Parameters<typeof loadAuthorizedDocumentById>[2],
  documentId: string
): Promise<IKBArticlePermissions> {
  const canChangeStatus = await canWriteKbArticles(user, tenant, 'update');
  const canDelete = await canWriteKbArticles(user, tenant, 'delete');
  if (!canChangeStatus || !(await hasPermission(user, 'document', 'read'))) {
    return { canEdit: false, canChangeStatus, canDelete };
  }
  const document = await withTransaction(knex, (trx) => loadAuthorizedDocumentById(
    trx, tenant, user, documentId, 'read', () => resolveMeetingDocumentBrowserActor(user, tenant)
  ));
  return {
    canEdit: Boolean(document && !isDocumentFieldRedacted(document, 'content')),
    canChangeStatus,
    canDelete,
  };
}

/** Whether the user may read this one article. No statement beyond the scope probe when nothing narrows the user. */
async function kbArticleReadable(
  knex: Knex,
  tenant: string,
  user: Parameters<typeof resolveKnowledgeBaseReadScope>[2],
  articleId: string
): Promise<boolean> {
  const scope = await resolveKnowledgeBaseReadScope(knex, tenant, user);
  if (!scope) return true;
  const query = tenantScopedTable(knex, 'kb_articles as ka', tenant).where('ka.article_id', articleId);
  scope.apply(query, 'ka');
  return Boolean(await query.first('ka.article_id'));
}

/**
 * The restriction an article should end up with, validated. `undefined` means
 * "leave it alone" (an update that names neither field). A client id that is
 * not this tenant's is refused rather than stored: a stale id in a restricted
 * list is an article nobody can read.
 */
async function resolveKbArticleClientRestriction(
  knex: Knex | Knex.Transaction,
  tenant: string,
  audience: string | null | undefined,
  input: { clientScope?: unknown; clientIds?: unknown },
): Promise<{ clientScope: KbArticleClientScope; clientIds: string[] } | undefined> {
  const hasScope = input.clientScope !== undefined;
  const hasIds = input.clientIds !== undefined;
  if (!hasScope && !hasIds) return undefined;

  if (hasScope && !isKbArticleClientScope(input.clientScope)) {
    throw new Error(`Unknown article client scope '${String(input.clientScope)}'.`);
  }
  const clientScope: KbArticleClientScope = hasScope
    ? (input.clientScope as KbArticleClientScope)
    : 'restricted';

  const violation = kbArticleClientScopeViolation(audience, clientScope);
  if (violation) throw new Error(violation);

  if (clientScope === 'all') return { clientScope, clientIds: [] };

  const requested = Array.isArray(input.clientIds)
    ? [...new Set(input.clientIds.filter((id): id is string => typeof id === 'string' && id.length > 0))]
    : [];
  if (requested.length > 0) {
    const rows = await tenantScopedTable(knex, 'clients', tenant)
      .whereIn('client_id', requested)
      .select<Array<{ client_id: string }>>('client_id');
    const known = new Set(rows.map((row) => String(row.client_id)));
    const unknown = requested.filter((id) => !known.has(id));
    if (unknown.length > 0) {
      throw new Error('One or more selected clients do not belong to this tenant.');
    }
  }
  return { clientScope, clientIds: requested };
}

async function publishKbArticleSearchEvent(
  eventType: 'KB_ARTICLE_CREATED' | 'KB_ARTICLE_UPDATED' | 'KB_ARTICLE_DELETED',
  tenant: string,
  articleId: string,
  options: {
    documentId?: string;
    userId?: string;
    changedFields?: string[];
    status?: string;
  },
): Promise<void> {
  try {
    const occurredAt = new Date().toISOString();
    await publishEvent({
      eventType,
      payload: {
        tenantId: tenant,
        occurredAt,
        articleId,
        documentId: options.documentId,
        userId: options.userId,
        changedFields: options.changedFields,
        status: options.status,
      },
    });
  } catch (eventError) {
    console.error(`[kbArticleActions] Failed to publish ${eventType} search event:`, eventError);
  }
}

/**
 * Creates a new KB article with its underlying document.
 * F081: Creates both document and kb_articles record atomically.
 */
export const createArticle = withAuth(
  async (
    user,
    { tenant },
    input: ICreateArticleInput
  ): Promise<IKBArticleWithDocument | ActionPermissionError> => {
    const { knex } = await createTenantKnex();

    if (!(await canWriteKbArticles(user, tenant, 'create'))) {
      return permissionError('Permission denied', 'documents:errors.permissions.denied');
    }

    const restriction = await resolveKbArticleClientRestriction(
      knex,
      tenant,
      input.audience ?? 'internal',
      input,
    );

    const article = await withTransaction(knex, (trx) =>
      createKbArticle(trx, { tenant, userId: user.user_id }, {
        ...input,
        ...(restriction ? { clientScope: restriction.clientScope, clientIds: restriction.clientIds } : {}),
      })
    );

    // Published after the writes land, never from inside a transaction.
    await publishKbArticleCreated(tenant, article, user.user_id);

    return article;
  }
);

/**
 * Updates KB article metadata (not document content).
 * F082: Updates KB metadata.
 */
export const updateArticle = withAuth(
  async (
    user,
    { tenant },
    articleId: string,
    input: IUpdateArticleInput
  ): Promise<IKBArticle | ActionPermissionError> => {
    const { knex } = await createTenantKnex();

    if (!(await canWriteKbArticles(user, tenant, 'update'))) {
      return permissionError('Permission denied', 'documents:errors.permissions.denied');
    }

    if (!articleId) {
      throw new Error('articleId is required');
    }

    const article = await withTransaction(knex, async (trx) => {
      const existing = await tenantScopedTable(trx, 'kb_articles', tenant)
        .where({ article_id: articleId })
        .forUpdate()
        .first();

      if (!existing) {
        throw new Error('Article not found');
      }

      const updates: Record<string, any> = {
        updated_at: trx.fn.now(),
        updated_by: user.user_id,
      };

      if (input.title !== undefined) {
        // Also update the document name
        await tenantScopedTable(trx, 'documents', tenant)
          .where({ document_id: existing.document_id })
          .update({
            document_name: input.title.trim(),
            updated_at: trx.fn.now(),
          });
      }

      if (input.slug !== undefined) {
        const newSlug = input.slug.trim();
        const existingSlug = await tenantScopedTable(trx, 'kb_articles', tenant)
          .where({ slug: newSlug })
          .whereNot('article_id', articleId)
          .first();
        if (existingSlug) {
          throw new Error('An article with this slug already exists');
        }
        updates.slug = newSlug;
      }

      if (input.articleType !== undefined) {
        updates.article_type = input.articleType;
      }

      if (input.audience !== undefined) {
        updates.audience = input.audience;
      }

      if (input.categoryId !== undefined) {
        updates.category_id = input.categoryId;
      }

      if (input.reviewCycleDays !== undefined) {
        updates.review_cycle_days = input.reviewCycleDays;
        if (input.reviewCycleDays) {
          updates.next_review_due = new Date(
            Date.now() + input.reviewCycleDays * 24 * 60 * 60 * 1000
          );
        }
      }

      if (input.status !== undefined) {
        updates.status = input.status;
      }

      // The restriction is validated against the audience the article ENDS UP
      // with, not the one it had: switching to `public` and keeping a
      // restriction must be refused in the same call.
      const restriction = await resolveKbArticleClientRestriction(
        trx,
        tenant,
        input.audience ?? existing.audience,
        input,
      );
      if (restriction) {
        updates.client_scope = restriction.clientScope;
      } else if (input.audience === 'public' && existing.client_scope === 'restricted') {
        // Changing the audience alone cannot leave an illegal pair behind.
        throw new Error(kbArticleClientScopeViolation('public', 'restricted') as string);
      }

      await tenantScopedTable(trx, 'kb_articles', tenant)
        .where({ article_id: articleId })
        .update(updates);

      if (restriction) {
        await replaceKbArticleClients(trx, tenant, articleId, restriction.clientIds, user.user_id);
      }

      const article = await tenantScopedTable(trx, 'kb_articles', tenant)
        .select(KB_ARTICLE_SELECT_COLUMNS)
        .where({ article_id: articleId })
        .first();

      await syncKbArticleClientVisibility(trx, tenant, article);

      return article as unknown as IKBArticle;
    });

    await publishKbArticleSearchEvent('KB_ARTICLE_UPDATED', tenant, article.article_id, {
      documentId: article.document_id,
      userId: user.user_id,
      changedFields: Object.keys(input),
      status: article.status,
    });
    return article;
  }
);

/**
 * Publishes an article (sets status=published, auto-sets is_client_visible).
 * F083: Sets status=published and auto-sets is_client_visible for client/public audience.
 */
export const publishArticle = withAuth(
  async (
    user,
    { tenant },
    articleId: string
  ): Promise<IKBArticle | ActionPermissionError> => {
    const { knex } = await createTenantKnex();

    if (!(await canWriteKbArticles(user, tenant, 'update'))) {
      return permissionError('Permission denied', 'documents:errors.permissions.denied');
    }

    if (!articleId) {
      throw new Error('articleId is required');
    }

    const article = await withTransaction(knex, async (trx) => {
      const existing = await tenantScopedTable(trx, 'kb_articles', tenant)
        .where({ article_id: articleId })
        .forUpdate()
        .first();

      if (!existing) {
        throw new Error('Article not found');
      }

      // Update article status
      await tenantScopedTable(trx, 'kb_articles', tenant)
        .where({ article_id: articleId })
        .update({
          status: 'published',
          published_at: trx.fn.now(),
          published_by: user.user_id,
          updated_at: trx.fn.now(),
          updated_by: user.user_id,
        });

      const article = await tenantScopedTable(trx, 'kb_articles', tenant)
        .select(KB_ARTICLE_SELECT_COLUMNS)
        .where({ article_id: articleId })
        .first();

      // Visibility follows the article: internal audience actively clears a stale true.
      await syncKbArticleClientVisibility(trx, tenant, article);

      return article as unknown as IKBArticle;
    });

    await publishKbArticleSearchEvent('KB_ARTICLE_UPDATED', tenant, article.article_id, {
      documentId: article.document_id,
      userId: user.user_id,
      changedFields: ['status', 'published_at', 'is_client_visible'],
      status: article.status,
    });
    return article;
  }
);

/**
 * Archives an article (sets status=archived, clears is_client_visible).
 * F084: Sets status=archived and clears is_client_visible.
 */
export const archiveArticle = withAuth(
  async (
    user,
    { tenant },
    articleId: string
  ): Promise<IKBArticle | ActionPermissionError> => {
    const { knex } = await createTenantKnex();

    if (!(await canWriteKbArticles(user, tenant, 'update'))) {
      return permissionError('Permission denied', 'documents:errors.permissions.denied');
    }

    if (!articleId) {
      throw new Error('articleId is required');
    }

    const article = await withTransaction(knex, async (trx) => {
      const existing = await tenantScopedTable(trx, 'kb_articles', tenant)
        .where({ article_id: articleId })
        .forUpdate()
        .first();

      if (!existing) {
        throw new Error('Article not found');
      }

      // Update article status
      await tenantScopedTable(trx, 'kb_articles', tenant)
        .where({ article_id: articleId })
        .update({
          status: 'archived',
          updated_at: trx.fn.now(),
          updated_by: user.user_id,
        });

      const article = await tenantScopedTable(trx, 'kb_articles', tenant)
        .select(KB_ARTICLE_SELECT_COLUMNS)
        .where({ article_id: articleId })
        .first();

      await syncKbArticleClientVisibility(trx, tenant, article);

      return article as unknown as IKBArticle;
    });

    await publishKbArticleSearchEvent('KB_ARTICLE_UPDATED', tenant, article.article_id, {
      documentId: article.document_id,
      userId: user.user_id,
      changedFields: ['status', 'is_client_visible'],
      status: article.status,
    });
    return article;
  }
);

/**
 * Permanently deletes an article and its underlying document.
 * Only allowed for draft or archived articles — published/in-review must be archived first.
 * Cascades remove kb_article_relations and kb_article_reviewers via FK; tag_mappings,
 * document_block_content, and the document itself are removed explicitly.
 */
export const deleteArticle = withAuth(
  async (
    user,
    { tenant },
    articleId: string
  ): Promise<{ success: true } | ActionPermissionError> => {
    const { knex } = await createTenantKnex();

    if (!(await canWriteKbArticles(user, tenant, 'delete'))) {
      return permissionError('Permission denied', 'documents:errors.permissions.denied');
    }

    if (!articleId) {
      throw new Error('articleId is required');
    }

    const deleted = await withTransaction(knex, async (trx) => {
      const existing = await tenantScopedTable(trx, 'kb_articles', tenant)
        .where({ article_id: articleId })
        .first();

      if (!existing) {
        throw new Error('Article not found');
      }

      if (existing.status !== 'draft' && existing.status !== 'archived') {
        throw new Error('Only draft or archived articles can be deleted. Archive the article first.');
      }

      await tenantScopedTable(trx, 'tag_mappings', tenant)
        .where({ tagged_id: articleId, tagged_type: 'knowledge_base_article' })
        .del();

      await tenantScopedTable(trx, 'kb_articles', tenant)
        .where({ article_id: articleId })
        .del();

      await tenantScopedTable(trx, 'document_block_content', tenant)
        .where({ document_id: existing.document_id })
        .del();

      await tenantScopedTable(trx, 'documents', tenant)
        .where({ document_id: existing.document_id })
        .del();

      return {
        success: true as const,
        documentId: existing.document_id as string,
      };
    });

    await publishKbArticleSearchEvent('KB_ARTICLE_DELETED', tenant, articleId, {
      documentId: deleted.documentId,
      userId: user.user_id,
    });
    return { success: true };
  }
);

/**
 * Submits an article for review.
 * F085: Creates reviewer assignments.
 */
export const submitForReview = withAuth(
  async (
    user,
    { tenant },
    articleId: string,
    reviewerUserIds: string[]
  ): Promise<boolean | ActionPermissionError> => {
    const { knex } = await createTenantKnex();

    if (!(await canWriteKbArticles(user, tenant, 'update'))) {
      return permissionError('Permission denied', 'documents:errors.permissions.denied');
    }

    if (!articleId) {
      throw new Error('articleId is required');
    }

    if (!reviewerUserIds?.length) {
      throw new Error('At least one reviewer is required');
    }

    // Dedupe so a repeated id cannot collide with itself on the unique index.
    const uniqueReviewerIds = Array.from(new Set(reviewerUserIds));

    await withTransaction(knex, async (trx) => {
      // Lock order is article -> reviewer rows, same as completeReview.
      const existing = await tenantScopedTable(trx, 'kb_articles', tenant)
        .where({ article_id: articleId })
        .forUpdate()
        .first();

      if (!existing) {
        throw new Error('Article not found');
      }

      // Validate all reviewer user IDs belong to this tenant. A failure throws and
      // rolls the whole transaction back, leaving the article status unchanged.
      const validUsers = await tenantScopedTable(trx, 'users', tenant)
        .select('user_id')
        .whereIn('user_id', uniqueReviewerIds);
      const validUserIds = new Set(validUsers.map((u: { user_id: string }) => u.user_id));
      const invalidIds = uniqueReviewerIds.filter((id) => !validUserIds.has(id));
      if (invalidIds.length > 0) {
        throw new Error(`Invalid reviewer user IDs: ${invalidIds.join(', ')}`);
      }

      // D1/D3: a published article is not demoted, so it stays visible to clients.
      // Anything else moves to review (and is therefore not client-visible).
      let nextStatus = existing.status;
      if (existing.status !== 'published') {
        nextStatus = 'review';
      }
      await tenantScopedTable(trx, 'kb_articles', tenant)
        .where({ article_id: articleId })
        .update({
          status: nextStatus,
          updated_at: trx.fn.now(),
          updated_by: user.user_id,
        });
      await syncKbArticleClientVisibility(trx, tenant, {
        document_id: existing.document_id,
        status: nextStatus,
        audience: existing.audience,
      });

      // Remove pending assignments for reviewers no longer selected; non-pending rows
      // for them stay as review history.
      await tenantScopedTable(trx, 'kb_article_reviewers', tenant)
        .where({ article_id: articleId, review_status: 'pending' })
        .whereNotIn('user_id', uniqueReviewerIds)
        .del();

      const reviewerRecords = uniqueReviewerIds.map((userId) => ({
        tenant,
        reviewer_id: randomUUID(),
        article_id: articleId,
        user_id: userId,
        review_status: 'pending',
        assigned_by: user.user_id,
        assigned_at: trx.fn.now(),
        reviewed_at: null,
        review_notes: null,
      }));

      // Re-requesting a reviewer who already decided resets their row to pending.
      await tenantScopedTable(trx, 'kb_article_reviewers', tenant)
        .insert(reviewerRecords)
        .onConflict(['tenant', 'article_id', 'user_id'])
        .merge(['review_status', 'assigned_by', 'assigned_at', 'reviewed_at', 'review_notes']);
    });

    return true;
  }
);

/**
 * Records a reviewer's decision.
 * F086: Records reviewer decision.
 */
export const completeReview = withAuth(
  async (
    user,
    { tenant },
    articleId: string,
    status: ReviewStatus,
    notes?: string
  ): Promise<boolean | ActionPermissionError> => {
    const { knex } = await createTenantKnex();

    if (!(await canWriteKbArticles(user, tenant, 'update'))) {
      return permissionError('Permission denied', 'documents:errors.permissions.denied');
    }

    if (!articleId) {
      throw new Error('articleId is required');
    }

    await withTransaction(knex, async (trx) => {
      // Lock the article first so this and submitForReview take locks in the same order.
      const article = await tenantScopedTable(trx, 'kb_articles', tenant)
        .where({ article_id: articleId })
        .forUpdate()
        .first();

      if (!article) {
        throw new Error('Article not found');
      }

      // Update the reviewer record
      const updated = await tenantScopedTable(trx, 'kb_article_reviewers', tenant)
        .where({
          article_id: articleId,
          user_id: user.user_id,
        })
        .update({
          review_status: status,
          review_notes: notes || null,
          reviewed_at: trx.fn.now(),
        });

      if (updated === 0) {
        throw new Error('You are not assigned as a reviewer for this article');
      }

      // Update article's last_reviewed metadata
      await tenantScopedTable(trx, 'kb_articles', tenant)
        .where({ article_id: articleId })
        .update({
          last_reviewed_at: trx.fn.now(),
          last_reviewed_by: user.user_id,
          updated_at: trx.fn.now(),
          updated_by: user.user_id,
        });
    });

    return true;
  }
);

/**
 * Gets available categories for KB article metadata and filters.
 */
export const getKnowledgeBaseCategories = withAuth(
  async (
    user,
    { tenant }
  ): Promise<IKBArticleCategory[] | ActionPermissionError> => {
    const { knex } = await createTenantKnex();

    if (!tenant || !(await canReadKnowledgeBase(user))) {
      return permissionError('Permission denied', 'documents:errors.permissions.denied');
    }

    const db = tenantDb(knex, tenant);
    const categoriesQuery = tenantScopedTable(knex, 'categories as c', tenant);
    db.tenantJoin(categoriesQuery, 'categories as p', 'p.category_id', 'c.parent_category', { type: 'left' });

    const rows = await categoriesQuery
      .select(
        'c.category_id as category_id',
        'c.board_id as board_id',
        'c.parent_category as parent_category',
        'c.standard_category_id as standard_category_id',
        'c.category_name as name',
        'p.category_name as parentName'
      )
      .orderBy('c.category_name', 'asc');

    // R9: every ITIL board owns its own copy of each standard category, so this tenant-wide list
    // would otherwise offer "Hardware" once per ITIL board. One entry stands for all the copies.
    const grouped = standardCategoryFilterOptions(
      rows as Array<{
        category_id: string;
        board_id: string | null;
        parent_category: string | null;
        standard_category_id: string | null;
        name: string;
        parentName?: string | null;
      }>
    );
    const aliasIdsByCategory = new Map<string, string[]>();
    for (const [alias, representative] of Object.entries(grouped.aliases)) {
      const aliases = aliasIdsByCategory.get(representative) ?? [];
      aliases.push(alias);
      aliasIdsByCategory.set(representative, aliases);
    }
    return grouped.categories.map((row) => ({
      id: row.category_id,
      name: row.parentName ? `${row.parentName} / ${row.name}` : row.name,
      aliasIds: aliasIdsByCategory.get(row.category_id) ?? [],
    }));
  }
);

/** Only the articles restricted to `clientId`. An unrestricted article is not "that client's". */
function filterArticlesByRestrictedClient(
  knex: Knex,
  tenant: string,
  query: Knex.QueryBuilder,
  clientId: string,
): void {
  const subquery = tenantDb(knex, tenant).table('kb_article_clients as kac')
    .select(knex.raw('1'))
    .whereRaw('kac.article_id = ka.article_id')
    .where('kac.client_id', clientId);
  query.whereExists(subquery).andWhere('ka.client_scope', 'restricted');
}

/**
 * Gets paginated articles with filters.
 * F087: Returns paginated articles with audience/status/type/category filters.
 */
export const getArticles = withAuth(
  async (
    user,
    { tenant },
    page: number = 1,
    pageSize: number = 20,
    filters: IArticleFilters = {}
  ): Promise<{ articles: IKBArticleWithDocument[]; total: number; totalPages: number } | ActionPermissionError> => {
    // Cap pageSize to prevent excessive queries
    const effectivePageSize = Math.min(Math.max(pageSize, 1), 100);

    const { knex } = await createTenantKnex();

    if (!(await canReadKnowledgeBase(user))) {
      return permissionError('Permission denied', 'documents:errors.permissions.denied');
    }

    let query = tenantScopedTable(knex, 'kb_articles as ka', tenant)
      .select([
        ...KB_ARTICLE_SELECT_COLUMNS.map((col) => `ka.${col}`),
        'd.document_name',
      ]);
    tenantDb(knex, tenant).tenantJoin(query, 'documents as d', 'd.document_id', 'ka.document_id', { type: 'left' });
    await applyKbArticleReadScope(knex, tenant, user, query);

    if (filters.status) {
      query = query.andWhere('ka.status', filters.status);
    }

    if (filters.audience) {
      query = query.andWhere('ka.audience', filters.audience);
    }

    if (filters.articleType) {
      query = query.andWhere('ka.article_type', filters.articleType);
    }

    if (filters.categoryId) {
      const category = sameCategoryOrStandardCopy('ka', 'category_id', [filters.categoryId], tenant);
      query = query.andWhereRaw(category.sql, category.bindings);
    }

    if (filters.clientId) {
      filterArticlesByRestrictedClient(knex, tenant, query, filters.clientId);
    }

    if (filters.search) {
      query = query.andWhere(function () {
        this.whereILike('d.document_name', `%${filters.search}%`)
          .orWhereILike('ka.slug', `%${filters.search}%`);
      });
    }

    // Filter by tag IDs (legacy)
    if (filters.tagIds && filters.tagIds.length > 0) {
      const tagIdSubquery = tenantDb(knex, tenant).table('tag_mappings as tm')
        .select(knex.raw('1'))
        .whereRaw('tm.tagged_id = ka.article_id')
        .where('tm.tagged_type', 'knowledge_base_article')
        .whereIn('tm.tag_id', filters.tagIds as string[]);

      query = query.whereExists(tagIdSubquery);
    }

    // Filter by tag text (used by TagFilter component)
    if (filters.tags && filters.tags.length > 0) {
      const tagDb = tenantDb(knex, tenant);
      const tagTextSubquery = tagDb.table('tag_mappings as tm')
        .select('tm.tagged_id')
        .where('tm.tagged_type', 'knowledge_base_article')
        .whereIn('td.tag_text', filters.tags as string[]);
      tagDb.tenantJoin(tagTextSubquery, 'tag_definitions as td', 'tm.tag_id', 'td.tag_id');

      query = query.whereIn('ka.article_id', tagTextSubquery);
    }

    // Get total count
    const countResult = await query.clone().clearSelect().count('* as count').first();
    const total = parseInt((countResult as any)?.count || '0', 10);

    // Get paginated results
    const offset = (page - 1) * effectivePageSize;
    const articles = await query
      .orderBy('ka.updated_at', 'desc')
      .limit(effectivePageSize)
      .offset(offset);

    return {
      articles: articles as IKBArticleWithDocument[],
      total,
      totalPages: Math.ceil(total / effectivePageSize),
    };
  }
);

/**
 * Finds documents in /Knowledge Base that have no corresponding kb_articles
 * record and creates one for each, so they appear in the KB article list.
 */
async function reconcileOrphanedKBDocuments(
  knex: Knex,
  tenant: string,
  userId: string
): Promise<void> {
  const db = tenantDb(knex, tenant);
  const orphanedQuery = tenantScopedTable(knex, 'documents as d', tenant);
  db.tenantJoin(orphanedQuery, 'kb_articles as ka', 'ka.document_id', 'd.document_id', { type: 'left' });

  const orphaned = await orphanedQuery
    .where('d.folder_path', '/Knowledge Base')
    .whereNull('ka.article_id')
    .select('d.document_id', 'd.document_name');

  if (orphaned.length === 0) return;

  // Collect existing slugs to avoid collisions
  const existingSlugs = await tenantScopedTable(knex, 'kb_articles', tenant)
    .select('slug');
  const slugSet = new Set(existingSlugs.map((r: { slug: string }) => r.slug));

  const records = orphaned.map((doc: { document_id: string; document_name: string }) => {
    let slug = generateSlug(doc.document_name || 'untitled');
    while (slugSet.has(slug)) {
      slug = `${slug}-${randomUUID().slice(0, 8)}`;
    }
    slugSet.add(slug);

    return {
      tenant,
      article_id: randomUUID(),
      document_id: doc.document_id,
      slug,
      article_type: 'how_to' as ArticleType,
      audience: 'internal' as ArticleAudience,
      status: 'draft' as ArticleStatus,
      // Explicit: a document that arrives here carries no restriction of its
      // own. An importer that needs one writes the document AND its article in
      // one transaction so this reconciler cannot win the race (the Hudu KB
      // pull does exactly that).
      client_scope: 'all',
      created_by: userId,
      updated_by: userId,
    };
  });

  await tenantScopedTable(knex, 'kb_articles', tenant).insert(records);
}

/**
 * Consolidated action: returns paginated articles, their tags, and available
 * filter tags in a single server round-trip. Also reconciles any documents
 * in /Knowledge Base that are missing a kb_articles record.
 */
export const getArticlesWithTags = withAuth(
  async (
    user,
    { tenant },
    page: number = 1,
    pageSize: number = 20,
    filters: IArticleFilters = {}
  ): Promise<{
    articles: IKBArticleWithDocument[];
    total: number;
    totalPages: number;
    articleTags: Record<string, ITag[]>;
    availableTags: ITag[];
    /** Per article: the clients a restricted article is visible to, named for the list. */
    articleClients: Record<string, Array<{ client_id: string; client_name: string }>>;
    /** Per article: the external system it was imported from, and whether that source has gone. */
    articleSources: Record<string, { integration: string; url: string | null; stale: boolean }>;
    permissions: IKnowledgeBasePermissions;
  } | ActionPermissionError> => {
    const effectivePageSize = Math.min(Math.max(pageSize, 1), 100);
    const { knex } = await createTenantKnex();

    if (!(await canReadKnowledgeBase(user))) {
      return permissionError('Permission denied', 'documents:errors.permissions.denied');
    }

    // Auto-create kb_articles for orphaned /Knowledge Base documents
    await reconcileOrphanedKBDocuments(knex, tenant, user.user_id);

    // --- articles query (same logic as getArticles) ---
    let query = tenantScopedTable(knex, 'kb_articles as ka', tenant)
      .select([
        ...KB_ARTICLE_SELECT_COLUMNS.map((col) => `ka.${col}`),
        'd.document_name',
      ]);
    tenantDb(knex, tenant).tenantJoin(query, 'documents as d', 'd.document_id', 'ka.document_id', { type: 'left' });
    await applyKbArticleReadScope(knex, tenant, user, query);

    if (filters.status) {
      query = query.andWhere('ka.status', filters.status);
    }
    if (filters.audience) {
      query = query.andWhere('ka.audience', filters.audience);
    }
    if (filters.articleType) {
      query = query.andWhere('ka.article_type', filters.articleType);
    }
    if (filters.categoryId) {
      const category = sameCategoryOrStandardCopy('ka', 'category_id', [filters.categoryId], tenant);
      query = query.andWhereRaw(category.sql, category.bindings);
    }
    if (filters.clientId) {
      filterArticlesByRestrictedClient(knex, tenant, query, filters.clientId);
    }
    if (filters.search) {
      query = query.andWhere(function () {
        this.whereILike('d.document_name', `%${filters.search}%`)
          .orWhereILike('ka.slug', `%${filters.search}%`);
      });
    }
    if (filters.tagIds && filters.tagIds.length > 0) {
      const tagIdSubquery = tenantDb(knex, tenant).table('tag_mappings as tm')
        .select(knex.raw('1'))
        .whereRaw('tm.tagged_id = ka.article_id')
        .where('tm.tagged_type', 'knowledge_base_article')
        .whereIn('tm.tag_id', filters.tagIds as string[]);

      query = query.whereExists(tagIdSubquery);
    }
    if (filters.tags && filters.tags.length > 0) {
      const tagDb = tenantDb(knex, tenant);
      const tagTextSubquery = tagDb.table('tag_mappings as tm')
        .select('tm.tagged_id')
        .where('tm.tagged_type', 'knowledge_base_article')
        .whereIn('td.tag_text', filters.tags as string[]);
      tagDb.tenantJoin(tagTextSubquery, 'tag_definitions as td', 'tm.tag_id', 'td.tag_id');

      query = query.whereIn('ka.article_id', tagTextSubquery);
    }

    const countResult = await query.clone().clearSelect().count('* as count').first();
    const total = parseInt((countResult as any)?.count || '0', 10);

    const offset = (page - 1) * effectivePageSize;
    const articles = (await query
      .orderBy('ka.updated_at', 'desc')
      .limit(effectivePageSize)
      .offset(offset)) as IKBArticleWithDocument[];

    // --- tags for the current page of articles ---
    const articleIds = articles.map((a) => a.article_id);
    const articleTags: Record<string, ITag[]> = {};

    if (articleIds.length > 0) {
      const tagDb = tenantDb(knex, tenant);
      const tagRowsQuery = tenantScopedTable(knex, 'tag_mappings as tm', tenant)
        .where('tm.tagged_type', 'knowledge_base_article')
        .whereIn('tm.tagged_id', articleIds)
        .select(
          'tm.mapping_id as tag_id',
          'td.board_id',
          'td.tag_text',
          'tm.tagged_id',
          'tm.tagged_type',
          'td.background_color',
          'td.text_color',
          'tm.tenant'
        );
      tagDb.tenantJoin(tagRowsQuery, 'tag_definitions as td', 'tm.tag_id', 'td.tag_id');

      const tagRows = await tagRowsQuery;

      for (const tag of tagRows) {
        if (!articleTags[tag.tagged_id]) {
          articleTags[tag.tagged_id] = [];
        }
        articleTags[tag.tagged_id].push(tag as unknown as ITag);
      }
    }

    // --- available tags for filter sidebar ---
    // A tag only an unreadable article carries is not offered: its text would name that article's subject.
    const mappedTags = tenantDb(knex, tenant).table('tag_mappings as tm')
      .select(knex.raw('1'))
      .whereRaw('tm.tag_id = td.tag_id');
    const tagScope = await resolveKnowledgeBaseReadScope(knex, tenant, user);
    if (tagScope) {
      tenantDb(knex, tenant).tenantJoin(mappedTags, 'kb_articles as tka', 'tka.article_id', 'tm.tagged_id');
      tagScope.apply(mappedTags, 'tka');
    }
    const availableTagDefs = await tenantScopedTable(knex, 'tag_definitions as td', tenant)
      .distinctOn('td.tag_text')
      .select('td.*')
      .where('td.tagged_type', 'knowledge_base_article')
      .whereExists(mappedTags)
      .orderBy('td.tag_text', 'asc')
      .orderBy('td.created_at', 'asc');

    const availableTags: ITag[] = availableTagDefs.map((def: any) => ({
      tag_id: def.tag_id,
      tenant,
      board_id: def.board_id || undefined,
      tag_text: def.tag_text,
      tagged_id: '',
      tagged_type: def.tagged_type,
      background_color: def.background_color,
      text_color: def.text_color,
    }));

    return {
      articles,
      total,
      totalPages: Math.ceil(total / effectivePageSize),
      articleTags,
      availableTags,
      articleClients: await loadRestrictedClientNames(knex, tenant, articles),
      articleSources: await loadArticleExternalSources(knex, tenant, articles),
      permissions: {
        canCreate: await canWriteKbArticles(user, tenant, 'create'),
        canUpdate: await canWriteKbArticles(user, tenant, 'update'),
        canDelete: await canWriteKbArticles(user, tenant, 'delete'),
      },
    };
  }
);

/**
 * Where each article on this page came from, for the articles that were
 * imported. An imported article whose source has been archived or deleted must
 * not go on looking freshly synced, so the integration flags its link `stale`
 * and the list says so. Nothing is deleted on either side.
 *
 * Read from the SHARED mapping table (`tenant_external_entity_mappings`), which
 * CE code may name; the Hudu integration itself is EE.
 */
async function loadArticleExternalSources(
  knex: Knex,
  tenant: string,
  articles: Array<{ article_id: string; document_id: string }>,
): Promise<Record<string, { integration: string; url: string | null; stale: boolean }>> {
  const sources: Record<string, { integration: string; url: string | null; stale: boolean }> = {};
  const documentIds = articles.map((article) => article.document_id).filter(Boolean);
  if (documentIds.length === 0) return sources;

  const rows = await tenantScopedTable(knex, 'tenant_external_entity_mappings', tenant)
    .where({ alga_entity_type: 'document' })
    .whereIn('alga_entity_id', documentIds)
    .select<Array<{ alga_entity_id: string; integration_type: string; metadata: Record<string, unknown> | null }>>(
      'alga_entity_id',
      'integration_type',
      'metadata',
    );
  const byDocument = new Map(rows.map((row) => [String(row.alga_entity_id), row]));

  for (const article of articles) {
    const row = byDocument.get(String(article.document_id));
    if (!row) continue;
    const metadata = (row.metadata ?? {}) as Record<string, unknown>;
    sources[article.article_id] = {
      integration: String(row.integration_type),
      url: typeof metadata.url === 'string' ? metadata.url : null,
      stale: metadata.stale === true,
    };
  }
  return sources;
}

/**
 * The clients each RESTRICTED article on this page is visible to, named. Only
 * restricted articles are read, so an ordinary list costs nothing extra.
 */
async function loadRestrictedClientNames(
  knex: Knex,
  tenant: string,
  articles: Array<{ article_id: string; client_scope?: string | null }>,
): Promise<Record<string, Array<{ client_id: string; client_name: string }>>> {
  const restricted = articles.filter((article) => article.client_scope === 'restricted');
  const byArticle: Record<string, Array<{ client_id: string; client_name: string }>> = {};
  if (restricted.length === 0) return byArticle;

  const db = tenantDb(knex, tenant);
  const rowsQuery = tenantScopedTable(knex, 'kb_article_clients as kac', tenant)
    .whereIn('kac.article_id', restricted.map((article) => article.article_id))
    .select('kac.article_id', 'kac.client_id', 'c.client_name');
  db.tenantJoin(rowsQuery, 'clients as c', 'c.client_id', 'kac.client_id', { type: 'left' });
  const rows = await rowsQuery;

  for (const article of restricted) byArticle[article.article_id] = [];
  for (const row of rows as Array<{ article_id: string; client_id: string; client_name: string | null }>) {
    byArticle[row.article_id]?.push({
      client_id: String(row.client_id),
      client_name: row.client_name ?? '',
    });
  }
  return byArticle;
}

/**
 * Gets a single article with its document content.
 * F088: Returns full article with document content.
 */
export const getArticle = withAuth(
  async (
    user,
    { tenant },
    articleId: string
  ): Promise<IKBArticleWithDocument | null | ActionPermissionError> => {
    const { knex } = await createTenantKnex();

    if (!(await canReadKnowledgeBase(user))) {
      return permissionError('Permission denied', 'documents:errors.permissions.denied');
    }

    if (!articleId) {
      return null;
    }

    const db = tenantDb(knex, tenant);
    const articleQuery = tenantScopedTable(knex, 'kb_articles as ka', tenant)
      .select([
        ...KB_ARTICLE_SELECT_COLUMNS.map((col) => `ka.${col}`),
        'd.document_name',
        'd.content',
        'd.file_id',
        'd.mime_type',
        'dbc.block_data',
      ]);
    db.tenantJoin(articleQuery, 'documents as d', 'd.document_id', 'ka.document_id', { type: 'left' });
    db.tenantJoin(articleQuery, 'document_block_content as dbc', 'dbc.document_id', 'ka.document_id', { type: 'left' });

    await applyKbArticleReadScope(knex, tenant, user, articleQuery);

    const article = await articleQuery
      .andWhere('ka.article_id', articleId)
      .first();

    if (!article) {
      return null;
    }

    // The editor round-trips the restriction by id; the reading view names the clients.
    const clients = (await loadRestrictedClientNames(knex, tenant, [article]))[articleId] ?? [];

    return {
      ...article,
      client_ids: clients.map((client) => client.client_id),
      clients,
      permissions: await resolveKbArticlePermissions(knex, tenant, user, article.document_id),
    } as IKBArticleWithDocument;
  }
);

/**
 * Gets articles that are past their review due date.
 * F089: Returns articles past next_review_due.
 */
export const getStaleArticles = withAuth(
  async (
    user,
    { tenant }
  ): Promise<IKBArticleWithDocument[] | ActionPermissionError> => {
    const { knex } = await createTenantKnex();

    if (!(await canReadKnowledgeBase(user))) {
      return permissionError('Permission denied', 'documents:errors.permissions.denied');
    }

    const articlesQuery = tenantScopedTable(knex, 'kb_articles as ka', tenant)
      .select([
        ...KB_ARTICLE_SELECT_COLUMNS.map((col) => `ka.${col}`),
        'd.document_name',
      ]);
    tenantDb(knex, tenant).tenantJoin(articlesQuery, 'documents as d', 'd.document_id', 'ka.document_id', { type: 'left' });

    await applyKbArticleReadScope(knex, tenant, user, articlesQuery);

    const articles = await articlesQuery
      .andWhere('ka.status', 'published')
      .andWhere('ka.next_review_due', '<=', knex.fn.now())
      .orderBy('ka.next_review_due', 'asc');

    return articles as IKBArticleWithDocument[];
  }
);

/**
 * Increments the view count for an article.
 * F090: Increments view_count.
 */
export const recordArticleView = withAuth(
  async (
    user,
    { tenant },
    articleId: string
  ): Promise<boolean | ActionPermissionError> => {
    const { knex } = await createTenantKnex();

    // No permission check - anyone who can view can record a view
    if (!articleId) {
      return false;
    }

    // Only an article the user can read counts a view; an unreadable one is answered as if it did not exist.
    if (!(await kbArticleReadable(knex, tenant, user, articleId))) return false;
    await tenantScopedTable(knex, 'kb_articles', tenant)
      .where({ article_id: articleId })
      .increment('view_count', 1);

    return true;
  }
);

/**
 * Records helpful/not helpful feedback.
 * F091: Increments helpful_count or not_helpful_count.
 */
export const recordArticleFeedback = withAuth(
  async (
    user,
    { tenant },
    articleId: string,
    helpful: boolean
  ): Promise<boolean | ActionPermissionError> => {
    const { knex } = await createTenantKnex();

    // No permission check - anyone can give feedback
    if (!articleId) {
      return false;
    }

    const column = helpful ? 'helpful_count' : 'not_helpful_count';

    if (!(await kbArticleReadable(knex, tenant, user, articleId))) return false;
    await tenantScopedTable(knex, 'kb_articles', tenant)
      .where({ article_id: articleId })
      .increment(column, 1);

    return true;
  }
);

/**
 * Gets KB article templates.
 * F092: Returns KB article templates.
 */
export const getArticleTemplates = withAuth(
  async (
    user,
    { tenant },
    articleType?: ArticleType
  ): Promise<IKBArticleTemplate[] | ActionPermissionError> => {
    const { knex } = await createTenantKnex();

    if (!(await canReadKnowledgeBase(user))) {
      return permissionError('Permission denied', 'documents:errors.permissions.denied');
    }

    let query = tenantScopedTable(knex, 'kb_article_templates', tenant)
      .select([
        'template_id', 'tenant', 'name', 'description',
        'article_type', 'is_default', 'created_at', 'updated_at',
      ]);

    if (articleType) {
      query = query.andWhere('article_type', articleType);
    }

    const templates = await query.orderBy('name', 'asc');

    return templates as IKBArticleTemplate[];
  }
);

// ---------------------------------------------------------------------------
// Import articles from uploaded files
// ---------------------------------------------------------------------------

export interface IImportFileInput {
  filename: string;
  content: string;
}

export interface IImportArticlesInput {
  files: IImportFileInput[];
  audience?: ArticleAudience;
  articleType?: ArticleType;
  categoryId?: string;
}

export interface IImportResult {
  total: number;
  imported: number;
  failed: Array<{ filename: string; error: string }>;
}

export type ImportJobStatus = 'pending' | 'processing' | 'completed' | 'failed';

export interface IStartArticleImportResult {
  jobId: string;
  total: number;
}

export interface IArticleImportStatus extends IImportResult {
  status: ImportJobStatus;
}

/** Job name is inlined: a vertical package must not import @alga-psa/jobs. */
const KB_ARTICLE_IMPORT_JOB = 'kb-article-import';

/** How long an unconsumed staging row may keep its file content. */
const KB_IMPORT_STAGING_TTL_MS = 24 * 60 * 60 * 1000;

function importFileExtension(filename: string): string {
  const match = /\.[^.]+$/.exec(filename.trim().toLowerCase());
  return match ? match[0] : '';
}

/**
 * Stages uploaded markdown/HTML files and hands the parsing to the
 * 'kb-article-import' background job. Parsing a multi-megabyte file used to run
 * inline in this action and could block the event loop for minutes; the action
 * now only validates and writes staging rows.
 */
export const startArticleImport = withAuth(
  async (
    user,
    { tenant },
    input: IImportArticlesInput
  ): Promise<IStartArticleImportResult | ActionPermissionError> => {
    const { knex } = await createTenantKnex();

    if (!(await canWriteKbArticles(user, tenant, 'create'))) {
      return permissionError('Permission denied', 'documents:errors.permissions.denied');
    }

    const files = input.files ?? [];
    if (files.length === 0) {
      throw new Error('No files provided');
    }
    if (files.length > KB_IMPORT_MAX_FILES) {
      throw new Error(`You can import at most ${KB_IMPORT_MAX_FILES} files at a time`);
    }

    let totalBytes = 0;
    for (const file of files) {
      if (!file.filename?.trim()) {
        throw new Error('Each file must have a name');
      }
      if (!KB_IMPORT_ALLOWED_EXTENSIONS.includes(importFileExtension(file.filename))) {
        throw new Error(`${file.filename}: unsupported file type. Use .md or .html`);
      }
      if (!file.content?.trim()) {
        throw new Error(`${file.filename} is empty`);
      }
      const fileBytes = Buffer.byteLength(file.content, 'utf8');
      if (fileBytes > KB_IMPORT_MAX_FILE_BYTES) {
        throw new Error(
          `${file.filename} is larger than ${Math.floor(KB_IMPORT_MAX_FILE_BYTES / (1024 * 1024))}MB`,
        );
      }
      totalBytes += fileBytes;
      if (totalBytes > KB_IMPORT_MAX_TOTAL_BYTES) {
        throw new Error(
          `This batch is larger than ${Math.floor(KB_IMPORT_MAX_TOTAL_BYTES / (1024 * 1024))}MB. Import fewer files at once.`,
        );
      }
    }

    // Swept opportunistically, whatever the row's status. Pending rows the
    // handler never consumed — a crash between the insert and the enqueue below
    // — would otherwise keep their file content forever, and settled rows would
    // pile up one per imported file for the life of the tenant. The job itself
    // finishes in minutes and nothing polls a batch after that, so a day is far
    // past the point where any row is still of interest.
    await tenantScopedTable(knex, 'kb_import_files', tenant)
      .where('created_at', '<', new Date(Date.now() - KB_IMPORT_STAGING_TTL_MS))
      .del()
      .catch(() => {});

    // Rows are written before the job is enqueued so the handler can never win
    // the race and find nothing to import. The batch id is replaced by the job
    // record id below, which is what the status action polls on.
    const importBatchId = randomUUID();
    const now = new Date();
    const rows = files.map((file) => ({
      tenant,
      import_file_id: randomUUID(),
      job_id: importBatchId,
      filename: file.filename,
      content: file.content,
      status: 'pending',
      audience: input.audience || 'internal',
      article_type: input.articleType || 'reference',
      category_id: input.categoryId || null,
      created_at: now,
      updated_at: now,
    }));

    await tenantScopedTable(knex, 'kb_import_files', tenant).insert(rows);

    const fileIds = rows.map((row) => row.import_file_id);

    // A failure here leaves the staged rows behind on purpose. On EE the enqueue
    // can throw after the workflow has already started, and deleting the rows
    // would pull the file content out from under a handler mid-import; the sweep
    // above collects them a day later instead.
    const { jobId } = await enqueueImmediateJob(KB_ARTICLE_IMPORT_JOB, {
      tenantId: tenant,
      userId: user.user_id,
      fileIds,
      metadata: { user_id: user.user_id, tenantId: tenant, fileCount: fileIds.length },
    });

    // The rows were written under a batch id because the job record id does not
    // exist until the job is enqueued. Re-key them so the status action can also
    // see the job row — but never fail the import over it. The job is already
    // running, and reporting failure would earn a retry that imports the whole
    // batch a second time. Polling falls back to the batch id, which the rows
    // still carry, and which the status action reads the same way.
    let pollId = jobId;
    try {
      await tenantScopedTable(knex, 'kb_import_files', tenant)
        .where({ job_id: importBatchId })
        .update({ job_id: jobId, updated_at: new Date() });
    } catch (error) {
      pollId = importBatchId;
      console.warn('[kbArticleImport] Could not re-key staged rows to the job id', {
        jobId,
        importBatchId,
        error: error instanceof Error ? error.message : String(error),
      });
    }

    return { jobId: pollId, total: rows.length };
  }
);

/**
 * Progress for a running import, polled by the import dialog.
 */
export const getArticleImportStatus = withAuth(
  async (
    user,
    { tenant },
    jobId: string
  ): Promise<IArticleImportStatus | ActionPermissionError> => {
    const { knex } = await createTenantKnex();

    if (!(await canWriteKbArticles(user, tenant, 'create'))) {
      return permissionError('Permission denied', 'documents:errors.permissions.denied');
    }

    if (!jobId) {
      throw new Error('jobId is required');
    }

    const rows: Array<{ filename: string; status: string; error: string | null }> =
      await tenantScopedTable(knex, 'kb_import_files', tenant)
        .where({ job_id: jobId })
        .select(['filename', 'status', 'error'])
        .orderBy('created_at', 'asc');

    const job = await tenantScopedTable(knex, 'jobs', tenant)
      .where({ job_id: jobId })
      .first('status');

    const imported = rows.filter((row) => row.status === 'imported').length;
    const failed = rows
      .filter(
        (row) => row.status === 'failed' || (job?.status === 'failed' && row.status !== 'imported'),
      )
      .map((row) => ({ filename: row.filename, error: row.error || 'Failed to import article' }));
    const settled = imported + failed.length === rows.length && rows.length > 0;

    let status: ImportJobStatus = 'processing';
    if (job?.status === 'failed') {
      status = 'failed';
    } else if (settled || job?.status === 'completed') {
      status = 'completed';
    } else if (job?.status === 'pending' && imported + failed.length === 0) {
      status = 'pending';
    }

    return { status, total: rows.length, imported, failed };
  }
);

/**
 * Creates an article pre-populated from a ticket's resolution data.
 * F093: Pre-populates article from ticket resolution data.
 */
export const createArticleFromTicket = withAuth(
  async (
    user,
    { tenant },
    ticketId: string
  ): Promise<IKBArticleWithDocument | ActionPermissionError> => {
    const { knex } = await createTenantKnex();

    if (!(await canWriteKbArticles(user, tenant, 'create'))) {
      return permissionError('Permission denied', 'documents:errors.permissions.denied');
    }

    if (!ticketId) {
      throw new Error('ticketId is required');
    }

    // Get the ticket
    const ticket = await tenantScopedTable(knex, 'tickets', tenant)
      .where({ ticket_id: ticketId })
      .first();

    if (!ticket) {
      throw new Error('Ticket not found');
    }

    // Build article content from ticket data (real description under "Problem")
    const title = `${ticket.title} - Resolution`;
    const content = buildKbArticleContentFromTicket(ticket);

    // Create the article through the shared model (avoids nested withAuth calls)
    const article = await withTransaction(knex, (trx) =>
      createKbArticle(trx, { tenant, userId: user.user_id }, {
        title,
        articleType: 'troubleshooting',
        audience: 'internal',
        content,
      })
    );

    await publishKbArticleCreated(tenant, article, user.user_id);

    return article;
  }
);
