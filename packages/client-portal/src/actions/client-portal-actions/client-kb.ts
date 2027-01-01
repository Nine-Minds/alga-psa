'use server';

import { IUser } from '@alga-psa/types';
import { isClientUserType } from '@alga-psa/types';
import { Knex } from 'knex';
import { canReadPublishedKnowledgeBase } from '@alga-psa/auth/lib/knowledgeBasePermissions';
import { withAuth } from '@alga-psa/auth';
import { getConnection, withTransaction, tenantDb } from '@alga-psa/db';
import type {
  IKBArticleWithDocument,
  ArticleType,
} from '@alga-psa/types';
import { applyKbArticleClientScopeSql } from '@alga-psa/authorization/knowledgeBaseClientScope';
import { getAuthenticatedClientId } from '../../lib/clientAuth';
import { clientPortalActionErrorFrom, type ClientPortalActionError } from './clientPortalActionErrors';

export interface ClientKBFilters {
  search?: string;
  articleType?: ArticleType;
  categoryId?: string;
  tags?: string[];
}

export interface PaginatedClientKBArticles {
  articles: IKBArticleWithDocument[];
  total: number;
  page: number;
  pageSize: number;
  totalPages: number;
}

/** A key that could be an `article_id`; anything else is a slug. */
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface ClientKBCategory {
  id: string;
  name: string;
  parent_id: string | null;
}

/**
 * Returns paginated KB articles visible to client portal users.
 * Only shows published articles with audience='client' or 'public'.
 */
export const getClientKBArticles = withAuth(
  async (
    user,
    { tenant },
    page: number = 1,
    pageSize: number = 20,
    filters: ClientKBFilters = {}
  ): Promise<PaginatedClientKBArticles | ClientPortalActionError> => {
    try {
      // Enforce client portal access only
      if (!isClientUserType(user.user_type)) {
        throw new Error('Access denied: Client portal actions are restricted to client users');
      }

    // Cap pageSize to prevent excessive queries
    const effectivePageSize = Math.min(Math.max(pageSize, 1), 100);

    const db = await getConnection(tenant);

    // Fetch real user record for permission check instead of hardcoding is_inactive
    const userRecord = await tenantDb(db, tenant).table('users')
      .select('user_id', 'email', 'user_type', 'is_inactive')
      .where({ user_id: user.user_id })
      .first();
    const userForPermission = {
      user_id: user.user_id,
      email: user.email,
      user_type: user.user_type,
      is_inactive: userRecord?.is_inactive ?? false,
      tenant,
    } as IUser;
    const canRead = await canReadPublishedKnowledgeBase(userForPermission, db);
    if (!canRead) {
      throw new Error('Insufficient permissions to view knowledge base');
    }

      return await withTransaction(db, async (trx: Knex.Transaction) => {
      const scopedDb = tenantDb(trx, tenant);
      // The reader's client comes from the session, never from the browser.
      const readerClientId = await getAuthenticatedClientId(trx, user.user_id, tenant);

      // Build query for client-visible published articles
      let query = scopedDb.table('kb_articles as ka')
        .select([
          'ka.article_id',
          'ka.tenant',
          'ka.document_id',
          'ka.slug',
          'ka.article_type',
          'ka.audience',
          'ka.status',
          'ka.view_count',
          'ka.helpful_count',
          'ka.not_helpful_count',
          'ka.category_id',
          'ka.published_at',
          'd.document_name',
        ])
        .andWhere('ka.status', 'published')
        .whereIn('ka.audience', ['client', 'public']);
      // An article restricted to other clients is absent from the list AND
      // from its total; the count is taken from this same query.
      applyKbArticleClientScopeSql(query, { articleAlias: 'ka', clientIds: [readerClientId], tenant });
      scopedDb.tenantJoin(query, 'documents as d', 'd.document_id', 'ka.document_id', { type: 'left' });

      // Apply filters
      if (filters.search) {
        query = query.andWhere(function () {
          this.whereILike('d.document_name', `%${filters.search}%`)
            .orWhereILike('ka.slug', `%${filters.search}%`);
        });
      }

      if (filters.articleType) {
        query = query.andWhere('ka.article_type', filters.articleType);
      }

      if (filters.categoryId) {
        query = query.andWhere('ka.category_id', filters.categoryId);
      }

      if (filters.tags && filters.tags.length > 0) {
        const tagQuery = scopedDb.table('tag_mappings as tm')
            .select('tm.tagged_id')
            .where('tm.tagged_type', 'knowledge_base_article')
            .whereIn('td.tag_text', filters.tags as readonly string[]);
        scopedDb.tenantJoin(tagQuery, 'tag_definitions as td', 'tm.tag_id', 'td.tag_id');
        query = query.whereIn('ka.article_id', tagQuery);
      }

      // Get total count
      const countResult = await query.clone().clearSelect().count('* as count').first();
      const total = parseInt((countResult as any)?.count || '0', 10);

      // Get paginated results
      const offset = (page - 1) * effectivePageSize;
      const articles = await query
        .orderBy('ka.published_at', 'desc')
        .limit(effectivePageSize)
        .offset(offset);

      return {
        articles: articles as IKBArticleWithDocument[],
        total,
        page,
        pageSize: effectivePageSize,
        totalPages: Math.ceil(total / effectivePageSize),
      };
      });
    } catch (error) {
      const expected = clientPortalActionErrorFrom(error);
      if (expected) {
        return expected;
      }
      throw error;
    }
  }
);

/**
 * Gets a single KB article by ID or slug for client portal viewing.
 * Only returns published articles with client or public audience.
 * Increments view count on successful retrieval.
 */
export const getClientKBArticle = withAuth(
  async (
    user,
    { tenant },
    articleIdOrSlug: string
  ): Promise<IKBArticleWithDocument | null | ClientPortalActionError> => {
    try {
      // Enforce client portal access only
      if (!isClientUserType(user.user_type)) {
        throw new Error('Access denied: Client portal actions are restricted to client users');
      }

    const db = await getConnection(tenant);

    // Fetch real user record for permission check instead of hardcoding is_inactive
    const userRecord = await tenantDb(db, tenant).table('users')
      .select('user_id', 'email', 'user_type', 'is_inactive')
      .where({ user_id: user.user_id })
      .first();
    const userForPermission = {
      user_id: user.user_id,
      email: user.email,
      user_type: user.user_type,
      is_inactive: userRecord?.is_inactive ?? false,
      tenant,
    } as IUser;
    const canRead = await canReadPublishedKnowledgeBase(userForPermission, db);
    if (!canRead) {
      throw new Error('Insufficient permissions to view knowledge base');
    }

      return await withTransaction(db, async (trx: Knex.Transaction) => {
      const scopedDb = tenantDb(trx, tenant);
      const readerClientId = await getAuthenticatedClientId(trx, user.user_id, tenant);

      // Try to find by ID first, then by slug
      let articleQuery = scopedDb.table('kb_articles as ka')
        .select([
          'ka.article_id',
          'ka.tenant',
          'ka.document_id',
          'ka.slug',
          'ka.article_type',
          'ka.audience',
          'ka.status',
          'ka.view_count',
          'ka.helpful_count',
          'ka.not_helpful_count',
          'ka.category_id',
          'ka.published_at',
          'ka.created_at',
          'ka.updated_at',
          'd.document_name',
          'dbc.block_data',
        ])
        .andWhere('ka.status', 'published')
        .whereIn('ka.audience', ['client', 'public'])
        .andWhere(function () {
          // `article_id` is a uuid column, so comparing it to a slug makes
          // Postgres refuse the whole statement ("invalid input syntax for type
          // uuid") — the by-slug lookup this action documents could never work.
          // Only ask the id branch when the key could be one.
          if (UUID_PATTERN.test(articleIdOrSlug)) {
            this.where('ka.article_id', articleIdOrSlug).orWhere('ka.slug', articleIdOrSlug);
          } else {
            this.where('ka.slug', articleIdOrSlug);
          }
        })
        .first();
      // Both lookups — by id and by slug — go through the same restriction.
      applyKbArticleClientScopeSql(articleQuery, { articleAlias: 'ka', clientIds: [readerClientId], tenant });
      scopedDb.tenantJoin(articleQuery, 'documents as d', 'd.document_id', 'ka.document_id', { type: 'left' });
      scopedDb.tenantJoin(articleQuery, 'document_block_content as dbc', 'dbc.document_id', 'ka.document_id', { type: 'left' });
      let article = await articleQuery;

      if (!article) {
        return null;
      }

      // Increment view count
      await scopedDb.table('kb_articles')
        .where({ article_id: article.article_id })
        .increment('view_count', 1);

      // Return with incremented count
      return {
        ...article,
        view_count: article.view_count + 1,
      } as IKBArticleWithDocument;
      });
    } catch (error) {
      const expected = clientPortalActionErrorFrom(error);
      if (expected) {
        return expected;
      }
      throw error;
    }
  }
);

/**
 * Records feedback (helpful/not helpful) for a KB article.
 */
export const recordClientKBFeedback = withAuth(
  async (
    user,
    { tenant },
    articleId: string,
    helpful: boolean
  ): Promise<boolean | ClientPortalActionError> => {
    try {
      // Enforce client portal access only
      if (!isClientUserType(user.user_type)) {
        throw new Error('Access denied: Client portal actions are restricted to client users');
      }

    const db = await getConnection(tenant);

      return await withTransaction(db, async (trx: Knex.Transaction) => {
      const scopedDb = tenantDb(trx, tenant);
      const readerClientId = await getAuthenticatedClientId(trx, user.user_id, tenant);

      // Verify article exists and is accessible
      const articleQuery = scopedDb.table('kb_articles as ka')
        .where({ 'ka.article_id': articleId, 'ka.status': 'published' })
        .whereIn('ka.audience', ['client', 'public'])
        .first();
      applyKbArticleClientScopeSql(articleQuery, { articleAlias: 'ka', clientIds: [readerClientId], tenant });
      const article = await articleQuery;

      if (!article) {
        throw new Error('Article not found or not accessible');
      }

      // Increment the appropriate counter
      const column = helpful ? 'helpful_count' : 'not_helpful_count';
      await scopedDb.table('kb_articles')
        .where({ article_id: articleId })
        .increment(column, 1);

      return true;
      });
    } catch (error) {
      const expected = clientPortalActionErrorFrom(error);
      if (expected) {
        return expected;
      }
      throw error;
    }
  }
);

/**
 * Gets KB categories for filtering in client portal.
 * Returns standard categories that have at least one published client/public article.
 */
export const getClientKBCategories = withAuth(
  async (
    user,
    { tenant }
  ): Promise<ClientKBCategory[] | ClientPortalActionError> => {
    try {
      // Enforce client portal access only
      if (!isClientUserType(user.user_type)) {
        throw new Error('Access denied: Client portal actions are restricted to client users');
      }

    const db = await getConnection(tenant);

      return await withTransaction(db, async (trx: Knex.Transaction) => {
      const scopedDb = tenantDb(trx, tenant);
      const readerClientId = await getAuthenticatedClientId(trx, user.user_id, tenant);

      // A category only another client's article uses must not appear: its name
      // would say what that article is about.
      const categoryArticles = scopedDb.table('kb_articles as ka')
        .select('*')
        .whereRaw('ka.category_id::text = sc.id::text')
        .andWhere('ka.status', 'published')
        .whereIn('ka.audience', ['client', 'public']);
      applyKbArticleClientScopeSql(categoryArticles, { articleAlias: 'ka', clientIds: [readerClientId], tenant });

      // standard_categories is a global reference table (no tenant column) — no tenant filter needed.
      // Tenant scoping comes from the kb_articles subquery which filters by tenant.
      const categoriesWithArticles = await scopedDb.table('standard_categories as sc')
        .select([
          'sc.id',
          'sc.category_name as name',
          'sc.parent_category_uuid as parent_id',
        ])
        .whereExists(categoryArticles)
        .orderBy('sc.display_order', 'asc');

      return categoriesWithArticles as ClientKBCategory[];
      });
    } catch (error) {
      const expected = clientPortalActionErrorFrom(error);
      if (expected) {
        return expected;
      }
      throw error;
    }
  }
);

/**
 * Gets unique tags used on published client/public KB articles.
 */
export const getClientKBTags = withAuth(
  async (
    user,
    { tenant }
  ): Promise<Array<{ tag_id: string; tag_text: string; tagged_id: string; tagged_type: string; background_color: string | null; text_color: string | null }> | ClientPortalActionError> => {
    try {
      if (!isClientUserType(user.user_type)) {
        throw new Error('Access denied: Client portal actions are restricted to client users');
      }

    const db = await getConnection(tenant);

      return await withTransaction(db, async (trx: Knex.Transaction) => {
      const scopedDb = tenantDb(trx, tenant);
      const readerClientId = await getAuthenticatedClientId(trx, user.user_id, tenant);
      const tagMappingsQuery = scopedDb.table('tag_mappings as tm')
        .select(trx.raw('1'))
        .whereRaw('tm.tag_id = td.tag_id');
      scopedDb.tenantJoin(tagMappingsQuery, 'kb_articles as ka', 'ka.article_id', 'tm.tagged_id');
      tagMappingsQuery
        .andWhere('ka.status', 'published')
        .whereIn('ka.audience', ['client', 'public']);
      // A tag only another client's article carries is not offered either.
      applyKbArticleClientScopeSql(tagMappingsQuery, { articleAlias: 'ka', clientIds: [readerClientId], tenant });

      const tags = await scopedDb.table('tag_definitions as td')
        .distinctOn('td.tag_text')
        .select('td.tag_id', 'td.tag_text', 'td.background_color', 'td.text_color')
        .where('td.tagged_type', 'knowledge_base_article')
        .whereExists(tagMappingsQuery)
        .orderBy('td.tag_text', 'asc')
        .orderBy('td.created_at', 'asc');

      return (tags || []).map((tag: any) => ({
        tag_id: tag.tag_id,
        tag_text: tag.tag_text,
        tagged_id: '',
        tagged_type: 'knowledge_base_article' as const,
        background_color: tag.background_color,
        text_color: tag.text_color,
      }));
      });
    } catch (error) {
      const expected = clientPortalActionErrorFrom(error);
      if (expected) {
        return expected;
      }
      throw error;
    }
  }
);
