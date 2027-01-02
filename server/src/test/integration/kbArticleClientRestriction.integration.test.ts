/**
 * A knowledge base article restricted to particular clients, against a REAL database.
 *
 * The restriction is a security boundary, so the cases that matter are the ones
 * where a client portal user of client B asks for client A's article in every
 * way the product offers: the list, its total, by id, by slug, the category and
 * tag lists, feedback, and the underlying document (a direct document URL, and
 * the embedded image hanging off the published article). Mocks cannot show
 * which rows a SQL predicate actually returns, which is the whole point.
 *
 * Also pinned: an unrestricted article still reaches both clients (no existing
 * behaviour changed), a restricted article with NO clients reaches neither
 * (never "all"), and removing a client's row leaves the article hidden rather
 * than public.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Knex } from 'knex';
import { randomUUID } from 'node:crypto';
import { tenantDb } from '@alga-psa/db';

import { createTestDbConnection } from '../../../test-utils/dbConfig';
import { createClient, createContact, createTenant, createUser } from '../../../test-utils/testDataFactory';
import type { IDocument, IUser } from '@alga-psa/types';

let db: Knex;
let tenantId: string;
let staffUserId: string;
let clientA: string;
let clientB: string;
let portalUserA: IUser;
let portalUserB: IUser;

vi.mock('server/src/lib/db', async () => {
  const actual = await vi.importActual<typeof import('server/src/lib/db')>('server/src/lib/db');
  return {
    ...actual,
    createTenantKnex: vi.fn(async () => ({ knex: db, tenant: tenantId })),
    getCurrentTenantId: vi.fn(async () => tenantId ?? null),
    runWithTenant: vi.fn(async (_tenant: string, fn: () => Promise<any>) => fn()),
    getConnection: vi.fn(async () => db),
  };
});

vi.mock('server/src/lib/tenant', () => ({
  getTenantForCurrentRequest: vi.fn(async () => tenantId ?? null),
  getTenantFromHeaders: vi.fn(() => tenantId ?? null),
}));

/** The portal actions resolve the caller from the session; swap it per assertion. */
let currentPortalUser: IUser | null = null;

vi.mock('@alga-psa/auth', async () => {
  const actual = await vi.importActual<Record<string, unknown>>('@alga-psa/auth');
  return {
    ...actual,
    withAuth:
      (handler: (...args: unknown[]) => Promise<unknown>) =>
      (...args: unknown[]) =>
        handler(currentPortalUser, { tenant: tenantId }, ...args),
  };
});

// Both halves of the portal KB read check: the permission (the portal plan
// grants it) is not what this suite is about — the client restriction is.
vi.mock('@alga-psa/auth/lib/knowledgeBasePermissions', () => ({
  canReadPublishedKnowledgeBase: vi.fn(async () => true),
}));

vi.mock('@alga-psa/authorization/knowledgeBasePermissions', () => ({
  canReadPublishedKnowledgeBase: vi.fn(async () => true),
}));

interface SeededArticle {
  articleId: string;
  documentId: string;
  slug: string;
}

async function seedPublishedArticle(options: {
  title: string;
  slug: string;
  clientScope: 'all' | 'restricted';
  clientIds?: string[];
  categoryId?: string | null;
}): Promise<SeededArticle> {
  const documentId = randomUUID();
  const articleId = randomUUID();
  const scoped = tenantDb(db, tenantId);

  await scoped.table('documents').insert({
    tenant: tenantId,
    document_id: documentId,
    document_name: options.title,
    user_id: staffUserId,
    created_by: staffUserId,
    order_number: 0,
    folder_path: '/Knowledge Base',
    // Derived from the article being published to clients, exactly as the app does.
    is_client_visible: true,
    entered_at: new Date(),
    updated_at: new Date(),
  });
  await scoped.table('document_block_content').insert({
    content_id: randomUUID(),
    document_id: documentId,
    tenant: tenantId,
    block_data: JSON.stringify([{ type: 'paragraph', content: [{ type: 'text', text: options.title, styles: {} }] }]),
    created_at: new Date(),
    updated_at: new Date(),
  });
  await scoped.table('kb_articles').insert({
    tenant: tenantId,
    article_id: articleId,
    document_id: documentId,
    slug: options.slug,
    article_type: 'how_to',
    audience: 'client',
    status: 'published',
    client_scope: options.clientScope,
    category_id: options.categoryId ?? null,
    published_at: new Date(),
    published_by: staffUserId,
    created_by: staffUserId,
    updated_by: staffUserId,
  });
  for (const clientId of options.clientIds ?? []) {
    await scoped.table('kb_article_clients').insert({
      tenant: tenantId,
      article_id: articleId,
      client_id: clientId,
      created_by: staffUserId,
    });
  }
  return { articleId, documentId, slug: options.slug };
}

let restrictedToA: SeededArticle;
let unrestricted: SeededArticle;
let restrictedToNobody: SeededArticle;
/** The embedded images: child documents of each article's body. */
let restrictedImageDocumentId: string;
let unrestrictedImageDocumentId: string;

let getClientKBArticles: typeof import('../../../../packages/client-portal/src/actions/client-portal-actions/client-kb').getClientKBArticles;
let getClientKBArticle: typeof import('../../../../packages/client-portal/src/actions/client-portal-actions/client-kb').getClientKBArticle;
let getClientKBCategories: typeof import('../../../../packages/client-portal/src/actions/client-portal-actions/client-kb').getClientKBCategories;
let getClientKBTags: typeof import('../../../../packages/client-portal/src/actions/client-portal-actions/client-kb').getClientKBTags;
let recordClientKBFeedback: typeof import('../../../../packages/client-portal/src/actions/client-portal-actions/client-kb').recordClientKBFeedback;
let authorizeAndRedactDocuments: typeof import('../../../../shared/lib/documentAuthorization').authorizeAndRedactDocuments;

describe('KB article client restriction (real DB)', () => {
  beforeAll(async () => {
    process.env.APP_ENV = process.env.APP_ENV || 'test';
    db = await createTestDbConnection();

    tenantId = await createTenant(db, 'KB Client Restriction Tenant');
    staffUserId = await createUser(db, tenantId, { username: 'kb-restriction-author' });
    clientA = await createClient(db, tenantId, 'Client A');
    clientB = await createClient(db, tenantId, 'Client B');

    const contactA = await createContact(db, tenantId, clientA, { fullName: 'Portal A' });
    const contactB = await createContact(db, tenantId, clientB, { fullName: 'Portal B' });
    const portalUserAId = await createUser(db, tenantId, {
      username: 'portal-a',
      user_type: 'client',
      contact_id: contactA,
    });
    const portalUserBId = await createUser(db, tenantId, {
      username: 'portal-b',
      user_type: 'client',
      contact_id: contactB,
    });
    portalUserA = {
      user_id: portalUserAId, tenant: tenantId, user_type: 'client', contact_id: contactA,
      clientId: clientA, email: 'portal-a@example.test', is_inactive: false,
    } as unknown as IUser;
    portalUserB = {
      user_id: portalUserBId, tenant: tenantId, user_type: 'client', contact_id: contactB,
      clientId: clientB, email: 'portal-b@example.test', is_inactive: false,
    } as unknown as IUser;

    restrictedToA = await seedPublishedArticle({
      title: 'Client A only runbook-fixture',
      slug: 'client-a-only-runbook',
      clientScope: 'restricted',
      clientIds: [clientA],
    });
    unrestricted = await seedPublishedArticle({
      title: 'Everyone runbook-fixture',
      slug: 'everyone-runbook',
      clientScope: 'all',
    });
    restrictedToNobody = await seedPublishedArticle({
      title: 'Nobody runbook-fixture',
      slug: 'restricted-to-nobody',
      clientScope: 'restricted',
      clientIds: [],
    });

    // An embedded image is a child document linked to its article's document.
    // Seeded for both articles: the restricted one must be refused to client B,
    // and the unrestricted one must still reach it (the published-parent rule).
    const scoped = tenantDb(db, tenantId);
    const seedEmbeddedImage = async (parentDocumentId: string): Promise<string> => {
      const imageDocumentId = randomUUID();
      await scoped.table('documents').insert({
        tenant: tenantId,
        document_id: imageDocumentId,
        document_name: 'diagram.png',
        user_id: staffUserId,
        created_by: staffUserId,
        order_number: 0,
        is_client_visible: true,
        entered_at: new Date(),
        updated_at: new Date(),
      });
      await scoped.table('document_associations').insert({
        tenant: tenantId,
        association_id: randomUUID(),
        document_id: imageDocumentId,
        entity_id: parentDocumentId,
        entity_type: 'document',
        created_at: new Date(),
      });
      return imageDocumentId;
    };
    restrictedImageDocumentId = await seedEmbeddedImage(restrictedToA.documentId);
    unrestrictedImageDocumentId = await seedEmbeddedImage(unrestricted.documentId);
    // The import also links the article's own document to its client. That link
    // must not let ANOTHER client's portal read the restricted article.
    await scoped.table('document_associations').insert({
      tenant: tenantId,
      association_id: randomUUID(),
      document_id: restrictedToA.documentId,
      entity_id: clientA,
      entity_type: 'client',
      created_at: new Date(),
    });

    const portal = await import('../../../../packages/client-portal/src/actions/client-portal-actions/client-kb');
    getClientKBArticles = portal.getClientKBArticles;
    getClientKBArticle = portal.getClientKBArticle;
    getClientKBCategories = portal.getClientKBCategories;
    getClientKBTags = portal.getClientKBTags;
    recordClientKBFeedback = portal.recordClientKBFeedback;
    const documentAuthorization = await import('../../../../shared/lib/documentAuthorization');
    authorizeAndRedactDocuments = documentAuthorization.authorizeAndRedactDocuments;
  }, 300_000);

  afterAll(async () => {
    await db?.destroy();
  });

  const asPortal = async <T>(user: IUser, work: () => Promise<T>): Promise<T> => {
    currentPortalUser = user;
    try {
      return await work();
    } finally {
      currentPortalUser = null;
    }
  };

  it("the list and its TOTAL hide another client's restricted article", async () => {
    // Scoped by a search term to this test's own three fixtures: the suite runs
    // its cases in a shuffled order, so an absolute total would depend on which
    // other case happened to run first.
    const list = (user: IUser) =>
      asPortal(user, () => getClientKBArticles(1, 50, { search: 'runbook-fixture' })) as Promise<{
        articles: Array<{ article_id: string }>; total: number;
      }>;
    const forA = await list(portalUserA);
    const forB = await list(portalUserB);

    const idsFor = (result: { articles: Array<{ article_id: string }> }) =>
      result.articles.map((article) => article.article_id);

    expect(idsFor(forA)).toContain(restrictedToA.articleId);
    expect(idsFor(forB)).not.toContain(restrictedToA.articleId);
    // Unrestricted reaches both: nothing about existing articles changed.
    expect(idsFor(forA)).toContain(unrestricted.articleId);
    expect(idsFor(forB)).toContain(unrestricted.articleId);
    // Restricted with NO client is visible to neither — never read as "all".
    expect(idsFor(forA)).not.toContain(restrictedToNobody.articleId);
    expect(idsFor(forB)).not.toContain(restrictedToNobody.articleId);
    // The count comes from the same query, so it cannot disagree with the page.
    expect(forA.total).toBe(2);
    expect(idsFor(forA)).toHaveLength(2);
    expect(forB.total).toBe(1);
    expect(idsFor(forB)).toHaveLength(1);
  });

  it('a lookup by id and by slug is refused for the other client', async () => {
    for (const key of [restrictedToA.articleId, restrictedToA.slug]) {
      expect(await asPortal(portalUserA, () => getClientKBArticle(key))).toMatchObject({
        article_id: restrictedToA.articleId,
      });
      expect(await asPortal(portalUserB, () => getClientKBArticle(key))).toBeNull();
    }
    // And the article nobody may see is refused to both.
    expect(await asPortal(portalUserA, () => getClientKBArticle(restrictedToNobody.slug))).toBeNull();
    expect(await asPortal(portalUserB, () => getClientKBArticle(restrictedToNobody.slug))).toBeNull();
  });

  it('feedback on another client’s restricted article is refused', async () => {
    await expect(
      asPortal(portalUserB, () => recordClientKBFeedback(restrictedToA.articleId, true))
    ).resolves.toEqual({ actionError: 'Article not found or not accessible' });
    expect(await asPortal(portalUserA, () => recordClientKBFeedback(restrictedToA.articleId, true))).toBe(true);
  });

  it('a category used only by another client’s article is not offered', async () => {
    const categoryRow = await db('standard_categories').first('id');
    if (!categoryRow) return; // No seeded categories in this database: nothing to assert.

    const categorised = await seedPublishedArticle({
      title: 'Client A categorised',
      slug: 'client-a-categorised',
      clientScope: 'restricted',
      clientIds: [clientA],
      categoryId: categoryRow.id,
    });

    const forA = (await asPortal(portalUserA, () => getClientKBCategories())) as Array<{ id: string }>;
    const forB = (await asPortal(portalUserB, () => getClientKBCategories())) as Array<{ id: string }>;
    expect(forA.map((category) => category.id)).toContain(String(categoryRow.id));
    expect(forB.map((category) => category.id)).not.toContain(String(categoryRow.id));

    await tenantDb(db, tenantId).table('kb_articles').where({ article_id: categorised.articleId }).del();
  });

  it('a tag only on another client’s article is not offered', async () => {
    const tagId = randomUUID();
    const scoped = tenantDb(db, tenantId);
    await scoped.table('tag_definitions').insert({
      tenant: tenantId,
      tag_id: tagId,
      tag_text: 'client-a-secret-topic',
      tagged_type: 'knowledge_base_article',
      created_at: new Date(),
    });
    await scoped.table('tag_mappings').insert({
      tenant: tenantId,
      mapping_id: randomUUID(),
      tag_id: tagId,
      tagged_id: restrictedToA.articleId,
      tagged_type: 'knowledge_base_article',
      created_at: new Date(),
    });

    const forA = (await asPortal(portalUserA, () => getClientKBTags())) as Array<{ tag_text: string }>;
    const forB = (await asPortal(portalUserB, () => getClientKBTags())) as Array<{ tag_text: string }>;
    expect(forA.map((tag) => tag.tag_text)).toContain('client-a-secret-topic');
    expect(forB.map((tag) => tag.tag_text)).not.toContain('client-a-secret-topic');
  });

  it('the document behind the article, and its embedded image, are refused to the other client', async () => {
    const read = async (user: IUser, documentId: string): Promise<boolean> => {
      const scoped = tenantDb(db, tenantId);
      const document = await scoped.table('documents').where({ document_id: documentId }).first();
      const authorized = await db.transaction((trx) =>
        authorizeAndRedactDocuments(trx, tenantId, user, [document as IDocument])
      );
      return authorized.length === 1;
    };

    // A direct document URL for the body, and the image hanging off it.
    expect(await read(portalUserB, restrictedToA.documentId)).toBe(false);
    expect(await read(portalUserB, restrictedImageDocumentId)).toBe(false);
    expect(await read(portalUserA, restrictedToA.documentId)).toBe(true);
    expect(await read(portalUserA, restrictedImageDocumentId)).toBe(true);
    // An UNRESTRICTED article's embedded image still reaches both clients
    // through the published-parent rule: nothing about that changed.
    expect(await read(portalUserB, unrestrictedImageDocumentId)).toBe(true);
    expect(await read(portalUserA, unrestrictedImageDocumentId)).toBe(true);
  });

  it('a public article cannot be restricted, in either order', async () => {
    const { kbArticleClientScopeViolation } = await import(
      '../../../../packages/authorization/src/knowledgeBaseClientScope'
    );
    expect(kbArticleClientScopeViolation('public', 'restricted')).toMatch(/cannot be limited/i);
    expect(kbArticleClientScopeViolation('client', 'restricted')).toBeNull();
    expect(kbArticleClientScopeViolation('public', 'all')).toBeNull();
  });

  it('removing the client leaves the article hidden, not public', async () => {
    const hidden = await seedPublishedArticle({
      title: 'Was client A only',
      slug: 'was-client-a-only',
      clientScope: 'restricted',
      clientIds: [clientA],
    });

    expect(await asPortal(portalUserA, () => getClientKBArticle(hidden.slug))).not.toBeNull();

    await tenantDb(db, tenantId).table('kb_article_clients')
      .where({ article_id: hidden.articleId, client_id: clientA })
      .del();

    expect(await asPortal(portalUserA, () => getClientKBArticle(hidden.slug))).toBeNull();
    expect(await asPortal(portalUserB, () => getClientKBArticle(hidden.slug))).toBeNull();
  });
});
