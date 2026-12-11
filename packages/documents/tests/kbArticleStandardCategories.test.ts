import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { itilSqliteKnex } from '../../../shared/test-utils/itilSqliteKnex';

let fixture: ReturnType<typeof itilSqliteKnex>;
vi.mock('@alga-psa/auth', () => ({ withAuth: (fn: any) => (...args: any[]) => fn({ user_id: 'user-1' }, { tenant: 'tenant-1' }, ...args), hasPermission: async () => true }));
vi.mock('@alga-psa/auth/lib/knowledgeBasePermissions', () => ({ canReadKnowledgeBase: async () => true }));
vi.mock('@alga-psa/authorization/knowledgeBaseReadAuthorization', () => ({ canMutateKnowledgeBaseArticles: async () => true, resolveKnowledgeBaseReadScope: async () => null }));
vi.mock('@alga-psa/db', async importOriginal => ({ ...await importOriginal<any>(), createTenantKnex: async () => ({ knex: fixture.db }) }));
vi.mock('@alga-psa/event-bus/publishers', () => ({ publishEvent: vi.fn() }));
vi.mock('@alga-psa/core', () => ({ enqueueImmediateJob: vi.fn() }));
vi.mock('@alga-psa/shared/models/kbArticleModel', () => ({ KB_ARTICLE_SELECT_COLUMNS: ['article_id', 'category_id'], generateKbArticleSlug: (s: string) => s }));
import { getArticles, getArticlesWithTags, getKnowledgeBaseCategories } from '../src/actions/kbArticleActions';

beforeEach(async () => {
  fixture = itilSqliteKnex();
  fixture.sqlite.exec(`
    CREATE TABLE categories (tenant text, category_id text, category_name text, board_id text, parent_category text, standard_category_id text);
    CREATE TABLE itil_category_remap (tenant text, old_category_id text, standard_category_id text);
    CREATE TABLE kb_articles (tenant text, article_id text, category_id text, document_id text, updated_at text);
    CREATE TABLE documents (tenant text, document_id text, document_name text, folder_path text);
    CREATE TABLE tag_mappings (tenant text, mapping_id text, tag_id text, tagged_id text, tagged_type text);
    CREATE TABLE tag_definitions (tenant text, tag_id text, tag_text text, board_id text, background_color text, text_color text);
  `);
  const query = (fixture.db.client as any)._query;
  // Tags are unrelated to category filtering. PostgreSQL's DISTINCT ON is not portable SQLite.
  (fixture.db.client as any)._query = (conn: any, q: any) => q.sql.includes('distinct on')
    ? Promise.resolve({ ...q, response: { command: 'SELECT', rows: [], rowCount: 0 } }) : query(conn, q);
  for (const board of ['a', 'b']) {
    await fixture.db('categories').insert({ tenant: 'tenant-1', category_id: board, category_name: 'Hardware', board_id: board, standard_category_id: 'hardware' });
    await fixture.db('kb_articles').insert({ tenant: 'tenant-1', article_id: board, category_id: board });
  }
  await fixture.db('categories').insert({ tenant: 'tenant-1', category_id: 'custom', category_name: 'Hardware', board_id: 'custom' });
  await fixture.db('kb_articles').insert({ tenant: 'tenant-1', article_id: 'custom', category_id: 'custom' });
  await fixture.db('kb_articles').insert({ tenant: 'tenant-2', article_id: 'foreign', category_id: 'a' });
});
afterEach(async () => fixture.close());

it.each([getArticles, getArticlesWithTags])('the category option matches articles assigned either board copy, without widening custom or tenant scope', async action => {
  expect(await getKnowledgeBaseCategories()).toEqual([
    { id: 'a', name: 'Hardware', aliasIds: ['b'] },
    { id: 'custom', name: 'Hardware', aliasIds: [] },
  ]);
  const standard = await action(1, 20, { categoryId: 'a' });
  expect(standard.total).toBe(2);
  expect(standard.articles.map(row => row.article_id).sort()).toEqual(['a', 'b']);
  const custom = await action(1, 20, { categoryId: 'custom' });
  expect(custom.articles.map(row => row.article_id)).toEqual(['custom']);
  const page = await action(2, 1, { categoryId: 'a' });
  expect(page.total).toBe(2);
  expect(page.totalPages).toBe(2);
  expect(page.articles).toHaveLength(1);
});

it('retains parent and child aliases when a new board changes the representative, without rewriting articles', async () => {
  await fixture.db('categories').insert({ tenant: 'tenant-1', category_id: 'child-b', category_name: 'Printer',
    board_id: 'b', parent_category: 'b', standard_category_id: 'printer' });
  await fixture.db('categories').insert({ tenant: 'tenant-2', category_id: 'foreign', category_name: 'Hardware',
    board_id: '0', standard_category_id: 'hardware' });
  const before = await fixture.db('kb_articles').select('*');
  expect(await getKnowledgeBaseCategories()).toContainEqual({ id: 'child-b', name: 'Hardware / Printer', aliasIds: [] });
  for (const [id, name, parent, standard] of [
    ['new-parent', 'Hardware', null, 'hardware'], ['new-child', 'Printer', 'new-parent', 'printer'],
  ]) {
    await fixture.db('categories').insert({ tenant: 'tenant-1', category_id: id, category_name: name,
      board_id: '0', parent_category: parent, standard_category_id: standard });
  }
  const options = await getKnowledgeBaseCategories();
  expect(options).toEqual([
    { id: 'custom', name: 'Hardware', aliasIds: [] },
    { id: 'new-parent', name: 'Hardware', aliasIds: ['a', 'b'] },
    { id: 'new-child', name: 'Hardware / Printer', aliasIds: ['child-b'] },
  ]);
  expect(await fixture.db('kb_articles').select('*')).toEqual(before);
});
