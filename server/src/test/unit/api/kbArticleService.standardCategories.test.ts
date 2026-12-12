import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { KbArticleService } from '../../../lib/api/services/KbArticleService';
import { itilSqliteKnex } from '../../../../../shared/test-utils/itilSqliteKnex';

const readScope = vi.hoisted(() => vi.fn());
vi.mock('@alga-psa/authorization/knowledgeBaseReadAuthorization', async importOriginal => ({
  ...await importOriginal<any>(), resolveKnowledgeBaseReadScope: readScope,
}));

describe('T297: REST KB category filters across boards', () => {
  const tenant = randomUUID(), foreignTenant = randomUUID();
  const context = { tenant, userId: randomUUID(), user: { user_id: randomUUID(), user_type: 'internal' } } as any;
  let fixture: ReturnType<typeof itilSqliteKnex>;
  let service: KbArticleService;

  beforeEach(async () => {
    readScope.mockReset().mockResolvedValue(null);
    fixture = itilSqliteKnex();
    fixture.sqlite.exec(`
      CREATE TABLE categories (tenant text, category_id text, standard_category_id text);
      CREATE TABLE itil_category_remap (tenant text, old_category_id text, standard_category_id text);
      CREATE TABLE documents (tenant text, document_id text, document_name text);
      CREATE TABLE kb_articles (tenant text, article_id text, category_id text, document_id text,
        client_scope text, slug text, article_type text, audience text, status text, next_review_due text,
        review_cycle_days integer, last_reviewed_at text, last_reviewed_by text, view_count integer,
        helpful_count integer, not_helpful_count integer, created_at text, updated_at text,
        created_by text, updated_by text, published_at text, published_by text);
    `);
    await fixture.db('categories').insert([
      { tenant, category_id: 'a', standard_category_id: 'hardware' },
      { tenant, category_id: 'b', standard_category_id: 'hardware' },
      { tenant, category_id: 'child-a', standard_category_id: 'printer' },
      { tenant, category_id: 'child-b', standard_category_id: 'printer' },
      { tenant, category_id: 'custom', standard_category_id: null },
      { tenant: foreignTenant, category_id: 'foreign', standard_category_id: 'hardware' },
      // A duplicate id in another tenant must not make the custom selection standard.
      { tenant: foreignTenant, category_id: 'custom', standard_category_id: 'hardware' },
    ]);
    await fixture.db('itil_category_remap').insert([
      { tenant, old_category_id: 'old', standard_category_id: 'hardware' },
      { tenant: foreignTenant, old_category_id: 'foreign-old', standard_category_id: 'hardware' },
    ]);
    for (const [id, audience] of [
      ['a', 'internal'], ['b', 'public'], ['child-a', 'internal'], ['child-b', 'public'],
      ['custom', 'public'], ['foreign', 'public'],
    ]) {
      await fixture.db('kb_articles').insert({ tenant, article_id: id, category_id: id, audience,
        status: 'published', article_type: 'how_to', document_id: id, client_scope: 'all' });
      await fixture.db('documents').insert({ tenant, document_id: id, document_name: `Article ${id}` });
    }
    await fixture.db('kb_articles').insert({ tenant: foreignTenant, article_id: 'other-tenant', category_id: 'a', audience: 'public' });
    await fixture.db('documents').insert({ tenant: foreignTenant, document_id: 'a', document_name: 'Foreign title' });
    service = new KbArticleService();
    vi.spyOn(service as any, 'getKnex').mockResolvedValue({ knex: fixture.db });
  });
  afterEach(async () => { vi.restoreAllMocks(); await fixture.close(); });

  const list = (category_id: string, page = 1, filters = {}) => service.list({
    filters: { category_id, ...filters }, page, limit: 1, sort: 'article_id', order: 'asc',
  }, context);

  it.each(['a', 'b', 'old', 'child-a', 'child-b'])('matches and counts both board copies for %s', async id => {
    const expected = id.startsWith('child') ? ['child-a', 'child-b'] : ['a', 'b'];
    for (const [index, articleId] of expected.entries()) {
      const result = await list(id, index + 1);
      expect(result.total).toBe(2);
      expect(result.data).toMatchObject([{ article_id: articleId, document_name: `Article ${articleId}` }]);
      expect(result.data).toHaveLength(1);
    }
  });

  it('keeps custom ids exact and cannot borrow foreign live or retained identities', async () => {
    expect(await list('custom')).toMatchObject({ data: [{ article_id: 'custom' }], total: 1 });
    expect(await list('foreign')).toMatchObject({ data: [{ article_id: 'foreign' }], total: 1 });
    expect(await list('foreign-old')).toEqual({ data: [], total: 0 });
    expect(await list('missing')).toEqual({ data: [], total: 0 });
  });

  it('applies caller read scope and additional filters to both result and count queries', async () => {
    const apply = vi.fn((query, alias) => query.where(`${alias}.audience`, 'public'));
    readScope.mockResolvedValue({ apply });
    expect(await list('a')).toMatchObject({ data: [{ article_id: 'b' }], total: 1 });
    expect(apply.mock.calls.map(([, alias]) => alias)).toEqual(['ka', 'kb_articles']);
    expect(readScope).toHaveBeenCalledWith(fixture.db, tenant, context.user);
    expect(await list('a', 1, { audience: 'internal' })).toEqual({ data: [], total: 0 });
    expect(await list('a', 1, { status: 'draft' })).toEqual({ data: [], total: 0 });
  });
});
