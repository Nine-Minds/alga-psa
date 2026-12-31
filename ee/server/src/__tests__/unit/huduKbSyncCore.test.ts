/**
 * syncHuduKbRealmCore — the Hudu article ↔ in-app document two-way sync.
 *
 * The Hudu client, the mapping persistence and the document models are faked;
 * the realm resolution, direction logic, echo suppression, newest-wins, draft
 * handling and the stale rule are REAL.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

const TENANT = 'tenant-hudu-kb';
const ACTOR = 'actor-user';
const CLIENT = 'cccccccc-cccc-cccc-cccc-cccccccccccc';
const HUDU_COMPANY = '1';

const createTenantKnexMock = vi.fn();
const resolveHuduCompanyIdForClientMock = vi.fn();
const getArticlesMock = vi.fn();
const listAllArticlesMock = vi.fn();
const getArticleMock = vi.fn();
const createArticleMock = vi.fn();
const updateArticleMock = vi.fn();
const getHuduKbMappingRowsMock = vi.fn();
const setHuduKbMappingRowMock = vi.fn();
const updateMetadataMock = vi.fn();
const createKbArticleMock = vi.fn();
const createKbArticleForDocumentMock = vi.fn();
const publishKbArticleCreatedMock = vi.fn();
const associationCreateMock = vi.fn();
const publishEventMock = vi.fn();
const publishWorkflowEventMock = vi.fn();
const previewCacheDeleteMock = vi.fn();
const mappingRealmsMock = vi.fn();
const realignRealmMock = vi.fn();

let documentRows: Array<Record<string, unknown>> = [];
let kbArticleRows: Array<Record<string, unknown>> = [];
let kbArticleClientRows: Array<Record<string, unknown>> = [];
let blockRows: Array<Record<string, unknown>> = [];
let associationRows: Array<Record<string, unknown>> = [];
let insertedBlocks: Array<Record<string, unknown>> = [];
let updatedBlocks: Array<Record<string, unknown>> = [];
let updatedDocuments: Array<Record<string, unknown>> = [];

function queryBuilder(table: string) {
  const state: {
    ids?: string[];
    filter: Record<string, unknown>;
    exclude: Array<[string, unknown]>;
  } = { filter: {}, exclude: [] };
  const qb: Record<string, any> = {};
  const rowsFor = () => {
    const source =
      table === 'documents' || table === 'documents as d'
        ? documentRows
        : table === 'document_block_content'
          ? blockRows
          : table === 'document_associations'
            ? associationRows
            : table === 'kb_articles' || table === 'kb_articles as ka'
              ? kbArticleRows
              : table === 'kb_article_clients' || table === 'kb_article_clients as kac'
                ? kbArticleClientRows
                : [];
    // kb_article_clients is keyed by article, every other faked table by document.
    const keyOf = (row: Record<string, unknown>) =>
      table.startsWith('kb_article_clients') ? String(row.article_id) : String(row.document_id);
    const bare = (key: string) => (key.includes('.') ? (key.split('.').pop() as string) : key);
    return source.filter(
      (row) =>
        (!state.ids || state.ids.includes(keyOf(row))) &&
        Object.entries(state.filter).every(([key, value]) => row[bare(key)] === value) &&
        state.exclude.every(([key, value]) => row[bare(key)] !== value)
    );
  };
  qb.where = vi.fn((arg: Record<string, unknown> | string, value?: unknown) => {
    if (typeof arg === 'string') {
      state.filter[arg] = value;
    } else {
      Object.assign(state.filter, arg ?? {});
    }
    return qb;
  });
  qb.andWhere = qb.where;
  qb.whereIn = vi.fn((_column: string, ids: string[]) => {
    state.ids = ids.map(String);
    return qb;
  });
  // `whereNot` and the one `?? is distinct from ?` shape the KB push uses are
  // real exclusions, not no-ops: a fake that ignored them would report every
  // article as pushable and hide the scope rule this suite exists to pin.
  qb.whereNot = vi.fn((column: string, value: unknown) => {
    state.exclude.push([column, value]);
    return qb;
  });
  qb.whereRaw = vi.fn((sql: string, bindings?: unknown[]) => {
    // `a is distinct from b` is a null-safe NOT EQUAL, so it excludes.
    if (/is distinct from/i.test(sql) && Array.isArray(bindings) && bindings.length === 2) {
      state.exclude.push([String(bindings[0]), bindings[1]]);
    }
    return qb;
  });
  qb.orderBy = vi.fn(() => qb);
  // Chainable like knex: listPushableDocuments calls .select() and THEN
  // .andWhere() on the same builder, so select must not resolve here.
  qb.select = vi.fn(() => qb);
  qb.first = vi.fn(async () => rowsFor()[0]);
  qb.insert = vi.fn(async (row: Record<string, unknown>) => {
    if (table === 'document_block_content') insertedBlocks.push(row);
    return [row];
  });
  qb.update = vi.fn(async (patch: Record<string, unknown>) => {
    if (table === 'document_block_content') updatedBlocks.push({ ...state.filter, ...patch });
    if (table === 'documents') updatedDocuments.push({ ...state.filter, ...patch });
    return 1;
  });
  qb.then = (resolve: (rows: unknown[]) => unknown) => Promise.resolve(rowsFor()).then(resolve);
  return qb;
}

const knexMock: any = vi.fn((table: string) => queryBuilder(table));
knexMock.raw = vi.fn((sql: string, binding?: unknown) => ({ sql, binding }));

vi.mock('server/src/lib/db', () => ({ createTenantKnex: createTenantKnexMock }));

vi.mock('@alga-psa/db', () => ({
  tenantDb: () => ({
    table: (table: string) => queryBuilder(table),
    tenantJoin: vi.fn(),
  }),
  withTransaction: async (_knex: unknown, callback: (trx: unknown) => unknown) =>
    callback({ fn: { now: () => 'now()' } }),
}));

vi.mock('@alga-psa/core/logger', () => ({
  default: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
}));

vi.mock('@alga-psa/event-bus/publishers', () => ({
  publishEvent: publishEventMock,
  publishWorkflowEvent: publishWorkflowEventMock,
}));

vi.mock('server/src/lib/cache/CacheFactory', () => ({
  CacheFactory: { getPreviewCache: () => ({ delete: previewCacheDeleteMock }) },
}));

vi.mock('@alga-psa/shared/models/kbArticleModel', () => ({
  createKbArticle: createKbArticleMock,
  createKbArticleForDocument: createKbArticleForDocumentMock,
  publishKbArticleCreated: publishKbArticleCreatedMock,
}));
vi.mock('@alga-psa/documents/models/documentAssociation', () => ({
  default: { create: associationCreateMock },
}));

vi.mock('@ee/lib/integrations/hudu/huduClient', async (importOriginal) => ({
  ...((await importOriginal()) as Record<string, unknown>),
  createHuduClient: async () => ({
    getArticles: getArticlesMock,
    listAllArticles: listAllArticlesMock,
    getArticle: getArticleMock,
    createArticle: createArticleMock,
    updateArticle: updateArticleMock,
  }),
}));

vi.mock('@ee/lib/integrations/hudu/companyMapping', async (importOriginal) => ({
  ...((await importOriginal()) as Record<string, unknown>),
  resolveHuduCompanyIdForClient: resolveHuduCompanyIdForClientMock,
}));

vi.mock('@ee/lib/integrations/hudu/kbMapping', async (importOriginal) => ({
  ...((await importOriginal()) as Record<string, unknown>),
  getHuduKbMappingRows: getHuduKbMappingRowsMock,
  setHuduKbMappingRow: setHuduKbMappingRowMock,
  updateHuduKbMappingMetadata: updateMetadataMock,
  getHuduKbMappingRealmsForDocuments: mappingRealmsMock,
  realignHuduKbMappingRealm: realignRealmMock,
}));

vi.mock('@ee/lib/integrations/hudu/referenceData', async (importOriginal) => ({
  ...((await importOriginal()) as Record<string, unknown>),
  buildHuduRecordUrl: () => 'https://hudu.example.com/a/kb-1',
}));

async function loadCore() {
  return import('@ee/lib/integrations/hudu/kbSyncCore');
}

function config(direction: 'pull' | 'push' | 'two_way', overrides: Record<string, unknown> = {}) {
  return {
    settings: {
      enabled: true,
      direction,
      include_central: false,
      include_drafts: false,
      push_unmapped: false,
      new_article_status: 'draft',
      new_article_audience: 'internal',
      ...overrides,
    },
    baseUrl: 'https://hudu.example.com',
  } as never;
}

function article(overrides: Record<string, unknown> = {}) {
  return {
    id: 5,
    company_id: 1,
    name: 'VPN Setup Guide',
    content: '<h2>VPN</h2><p>Install the client.</p>',
    draft: false,
    archived: false,
    updated_at: '2026-12-02T10:00:00.000Z',
    ...overrides,
  };
}

function mappingRow(overrides: Record<string, unknown> = {}) {
  return {
    id: 'kbmap-1',
    tenant: TENANT,
    integration_type: 'hudu',
    alga_entity_type: 'document',
    alga_entity_id: 'doc-1',
    external_entity_id: '5',
    external_realm_id: HUDU_COMPANY,
    sync_status: 'manual_link',
    last_synced_at: null,
    metadata: {},
    created_at: 'x',
    updated_at: 'x',
    document_name: 'VPN Setup Guide',
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  documentRows = [];
  kbArticleRows = [];
  kbArticleClientRows = [];
  blockRows = [];
  associationRows = [];
  insertedBlocks = [];
  updatedBlocks = [];
  updatedDocuments = [];
  createTenantKnexMock.mockResolvedValue({ knex: knexMock, tenant: TENANT });
  resolveHuduCompanyIdForClientMock.mockResolvedValue(HUDU_COMPANY);
  getArticlesMock.mockResolvedValue([]);
  listAllArticlesMock.mockResolvedValue([]);
  getHuduKbMappingRowsMock.mockResolvedValue([]);
  mappingRealmsMock.mockResolvedValue(new Map());
  realignRealmMock.mockResolvedValue(1);
  updateMetadataMock.mockResolvedValue(1);
  publishEventMock.mockResolvedValue('event-1');
  publishWorkflowEventMock.mockResolvedValue(undefined);
  previewCacheDeleteMock.mockResolvedValue(undefined);
  // The shared model writes the document, its block content and the kb_articles
  // row in one transaction; the fake records all three so readDocument and the
  // conversion probe see what the real one would.
  createKbArticleMock.mockImplementation(async (_trx, context, input) => {
    const documentId = `doc-new-${documentRows.length + 1}`;
    const articleId = `article-new-${kbArticleRows.length + 1}`;
    documentRows.push({
      document_id: documentId,
      document_name: input.title,
      updated_at: '2026-12-02T11:00:00.000Z',
      folder_path: '/Knowledge Base',
      created_by: context.userId,
      tenant: context.tenant,
    });
    blockRows.push({ document_id: documentId, block_data: JSON.stringify(input.content ?? []) });
    insertedBlocks.push({ document_id: documentId, block_data: JSON.stringify(input.content ?? []) });
    kbArticleRows.push({
      article_id: articleId,
      document_id: documentId,
      status: input.status ?? 'draft',
      audience: input.audience ?? 'internal',
      client_scope: input.clientScope ?? 'all',
    });
    return { article_id: articleId, document_id: documentId, status: input.status ?? 'draft' };
  });
  createKbArticleForDocumentMock.mockImplementation(async (_trx, _context, documentId, input) => {
    const articleId = `article-converted-${kbArticleRows.length + 1}`;
    kbArticleRows.push({
      article_id: articleId,
      document_id: documentId,
      status: input.status ?? 'draft',
      audience: input.audience ?? 'internal',
      client_scope: input.clientScope ?? 'all',
    });
    return { article_id: articleId, document_id: documentId, status: input.status ?? 'draft' };
  });
  publishKbArticleCreatedMock.mockResolvedValue(undefined);
  associationCreateMock.mockResolvedValue({ association_id: 'assoc-1' });
  setHuduKbMappingRowMock.mockImplementation(async (_knex, _tenant, input) => ({
    ok: true,
    mapping: mappingRow({
      id: 'kbmap-new',
      alga_entity_id: input.documentId,
      external_entity_id: String(input.huduArticleId),
      metadata: input.metadata ?? {},
    }),
  }));
});

describe('gates and realm resolution', () => {
  it('returns disabled when the KB sync is off', async () => {
    const { syncHuduKbRealmCore } = await loadCore();
    expect(
      await syncHuduKbRealmCore(TENANT, ACTOR, CLIENT, { config: config('pull', { enabled: false }) })
    ).toEqual({ state: 'disabled' });
    expect(getArticlesMock).not.toHaveBeenCalled();
  });

  it('returns unmapped when the client has no Hudu company', async () => {
    resolveHuduCompanyIdForClientMock.mockResolvedValue(null);
    const { syncHuduKbRealmCore } = await loadCore();
    expect(await syncHuduKbRealmCore(TENANT, ACTOR, CLIENT, { config: config('pull') })).toEqual({
      state: 'unmapped',
    });
  });

  it('reads the company list for a client realm', async () => {
    const { syncHuduKbRealmCore } = await loadCore();
    await syncHuduKbRealmCore(TENANT, ACTOR, CLIENT, { config: config('pull') });
    expect(getArticlesMock).toHaveBeenCalledWith(1);
    expect(listAllArticlesMock).not.toHaveBeenCalled();
  });

  it('walks the global pages and keeps only company-less articles for the central realm', async () => {
    listAllArticlesMock.mockResolvedValue([
      article({ id: 90, company_id: null, name: 'MSP Playbook' }),
      article({ id: 91, company_id: 1, name: 'Client doc' }),
    ]);
    const { syncHuduKbRealmCore } = await loadCore();
    const result = await syncHuduKbRealmCore(TENANT, ACTOR, null, { config: config('pull') });

    expect(getArticlesMock).not.toHaveBeenCalled();
    expect(result).toMatchObject({ state: 'ok', created: 1 });
    expect(setHuduKbMappingRowMock).toHaveBeenCalledWith(
      expect.anything(),
      TENANT,
      expect.objectContaining({ huduArticleId: 90, huduCompanyId: null })
    );
  });
});

describe('pull', () => {
  it('creates a KB article restricted to the mapped client, with block content, and associates the client', async () => {
    getArticlesMock.mockResolvedValue([article()]);

    const { syncHuduKbRealmCore } = await loadCore();
    const result = await syncHuduKbRealmCore(TENANT, ACTOR, CLIENT, { config: config('pull') });

    expect(result).toMatchObject({ state: 'ok', created: 1 });
    // A real KB article, restricted to the one client this Hudu company is mapped to.
    expect(createKbArticleMock).toHaveBeenCalledWith(
      expect.anything(),
      { tenant: TENANT, userId: ACTOR },
      expect.objectContaining({
        title: 'VPN Setup Guide',
        status: 'draft',
        audience: 'internal',
        clientScope: 'restricted',
        clientIds: [CLIENT],
      })
    );
    expect(associationCreateMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ entity_id: CLIENT, entity_type: 'client' })
    );
    // The body really was converted to blocks, not stored as HTML.
    const blocks = JSON.parse(String(insertedBlocks[0].block_data));
    expect(blocks[0].type).toBe('heading');
  });

  it('creates an UNRESTRICTED tenant-level article (no association) for the central KB', async () => {
    listAllArticlesMock.mockResolvedValue([article({ id: 90, company_id: null })]);
    const { syncHuduKbRealmCore } = await loadCore();
    await syncHuduKbRealmCore(TENANT, ACTOR, null, { config: config('pull') });
    expect(associationCreateMock).not.toHaveBeenCalled();
    expect(createKbArticleMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.objectContaining({ clientScope: 'all', clientIds: [] })
    );
  });

  it('a later sync rewrites the title and body and nothing else', async () => {
    getArticlesMock.mockResolvedValue([article({ name: 'VPN Setup Guide v2' })]);
    getHuduKbMappingRowsMock.mockResolvedValue([mappingRow()]);
    documentRows = [
      { document_id: 'doc-1', document_name: 'VPN Setup Guide', updated_at: '2026-12-01T10:00:00.000Z' },
    ];
    blockRows = [{ document_id: 'doc-1', block_data: JSON.stringify([{ type: 'paragraph' }]) }];
    // The tenant has since published it to its client and restricted it.
    kbArticleRows = [
      {
        article_id: 'article-1',
        document_id: 'doc-1',
        status: 'published',
        audience: 'client',
        client_scope: 'restricted',
      },
    ];

    const { syncHuduKbRealmCore } = await loadCore();
    const result = await syncHuduKbRealmCore(TENANT, ACTOR, CLIENT, { config: config('pull') });

    expect(result).toMatchObject({ state: 'ok', updated: 1 });
    // Only the document's name and body were written: the editorial decisions
    // made after the import are the tenant's, not the sync's.
    expect(updatedDocuments.map((row) => Object.keys(row).sort())).toEqual([
      ['document_id', 'document_name', 'edited_by', 'updated_at'],
    ]);
    expect(createKbArticleForDocumentMock).not.toHaveBeenCalled();
    expect(kbArticleRows[0]).toMatchObject({
      status: 'published',
      audience: 'client',
      client_scope: 'restricted',
    });
  });

  it('a Hudu DRAFT arrives as a draft even when new imports are configured published', async () => {
    getArticlesMock.mockResolvedValue([article({ draft: true })]);
    const { syncHuduKbRealmCore } = await loadCore();

    await syncHuduKbRealmCore(TENANT, ACTOR, CLIENT, {
      config: config('pull', { include_drafts: true, new_article_status: 'published' }),
    });

    expect(createKbArticleMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.objectContaining({ status: 'draft' })
    );
  });

  it('the configured status and audience are used for a NON-draft import', async () => {
    getArticlesMock.mockResolvedValue([article()]);
    const { syncHuduKbRealmCore } = await loadCore();

    await syncHuduKbRealmCore(TENANT, ACTOR, CLIENT, {
      config: config('pull', { new_article_status: 'published', new_article_audience: 'client' }),
    });

    expect(createKbArticleMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.objectContaining({ status: 'published', audience: 'client' })
    );
  });

  it('skips drafts unless include_drafts is on', async () => {
    getArticlesMock.mockResolvedValue([article({ draft: true })]);
    const { syncHuduKbRealmCore } = await loadCore();

    const skipped = await syncHuduKbRealmCore(TENANT, ACTOR, CLIENT, { config: config('pull') });
    expect(skipped).toMatchObject({ state: 'ok', skipped: 1, created: 0 });

    const included = await syncHuduKbRealmCore(TENANT, ACTOR, CLIENT, {
      config: config('pull', { include_drafts: true }),
    });
    expect(included).toMatchObject({ state: 'ok', created: 1 });
  });

  it('falls back to a single GET when the list payload carries no body', async () => {
    getArticlesMock.mockResolvedValue([{ ...article(), content: undefined }]);
    getArticleMock.mockResolvedValue(article({ content: '<p>Fetched body.</p>' }));

    const { syncHuduKbRealmCore } = await loadCore();
    const result = await syncHuduKbRealmCore(TENANT, ACTOR, CLIENT, { config: config('pull') });

    expect(getArticleMock).toHaveBeenCalledWith(5);
    expect(result).toMatchObject({ state: 'ok', created: 1 });
  });

  it('updates the mapped document when the Hudu body changed', async () => {
    getArticlesMock.mockResolvedValue([article({ content: '<p>Updated body.</p>' })]);
    getHuduKbMappingRowsMock.mockResolvedValue([mappingRow()]);
    documentRows = [
      { document_id: 'doc-1', document_name: 'VPN Setup Guide', updated_at: '2026-12-01T10:00:00.000Z' },
    ];
    blockRows = [{ document_id: 'doc-1', block_data: '[]', content_id: 'c-1' }];

    const { syncHuduKbRealmCore } = await loadCore();
    const result = await syncHuduKbRealmCore(TENANT, ACTOR, CLIENT, { config: config('pull') });

    expect(result).toMatchObject({ state: 'ok', updated: 1, created: 0 });
    expect(updatedBlocks.length).toBe(1);
    expect(updatedDocuments[0]).toMatchObject({ document_name: 'VPN Setup Guide', edited_by: ACTOR });
  });

  it('ECHO SUPPRESSION: skips an article identical to the body we last applied', async () => {
    const { huduPayloadHash } = await import('@ee/lib/integrations/hudu/syncFingerprint');
    const current = article();
    const hash = huduPayloadHash({ name: current.name, content: current.content });

    getArticlesMock.mockResolvedValue([current]);
    getHuduKbMappingRowsMock.mockResolvedValue([mappingRow({ metadata: { last_pull_hash: hash } })]);
    documentRows = [
      { document_id: 'doc-1', document_name: 'Something else', updated_at: '2026-12-01T10:00:00.000Z' },
    ];

    const { syncHuduKbRealmCore } = await loadCore();
    const result = await syncHuduKbRealmCore(TENANT, ACTOR, CLIENT, { config: config('pull') });

    expect(result).toMatchObject({ state: 'ok', skipped: 1, updated: 0 });
    expect(updatedBlocks.length).toBe(0);
  });

  it('a pull stamps the PUSH fingerprint, so two_way never rewrites the article', async () => {
    // Markup the conservative serializer cannot reproduce verbatim: the body we
    // would push back is NOT the body Hudu gave us.
    const current = article({ content: '<h1>Runbook</h1><div>Hudu body.</div>' });
    getArticlesMock.mockResolvedValue([current]);
    getHuduKbMappingRowsMock.mockResolvedValue([mappingRow()]);
    documentRows = [
      { document_id: 'doc-1', document_name: 'Old name', updated_at: '2026-12-01T10:00:00.000Z' },
    ];
    blockRows = [{ document_id: 'doc-1', block_data: JSON.stringify([]) }];

    const { syncHuduKbRealmCore } = await loadCore();
    const result = await syncHuduKbRealmCore(TENANT, ACTOR, CLIENT, { config: config('two_way') });

    expect(result).toMatchObject({ state: 'ok', updated: 1 });
    // The HTML/BlockNote round trip is lossy, so the body we would push back
    // differs from the body we received. The pull records that push-shaped
    // hash; without it the next push sees a "local edit" and overwrites the
    // untouched Hudu article with the degraded version.
    const { huduPayloadHash } = await import('@ee/lib/integrations/hudu/syncFingerprint');
    const { blocksToHuduHtml, huduHtmlToBlocks } = await import(
      '@ee/lib/integrations/hudu/articleContent'
    );
    const roundTripped = blocksToHuduHtml(await huduHtmlToBlocks(current.content));
    const lastCall = updateMetadataMock.mock.calls.at(-1) as unknown[];
    const patch = lastCall[3] as Record<string, unknown>;
    expect(patch.last_push_hash).toBe(
      huduPayloadHash({ name: current.name, content: roundTripped })
    );
    expect(patch.last_pull_hash).toBe(
      huduPayloadHash({ name: current.name, content: current.content })
    );
    // The two fingerprints genuinely differ here — that gap is the bug this
    // guards: without the push stamp the next run reads our own import as a
    // local edit.
    expect(patch.last_push_hash).not.toBe(patch.last_pull_hash);
    expect(updateArticleMock).not.toHaveBeenCalled();
  });

  it('publishes a search event for the document it wrote', async () => {
    getArticlesMock.mockResolvedValue([article()]);

    const { syncHuduKbRealmCore } = await loadCore();
    await syncHuduKbRealmCore(TENANT, ACTOR, CLIENT, { config: config('pull') });

    expect(publishEventMock).toHaveBeenCalledWith(
      expect.objectContaining({
        eventType: 'DOCUMENT_UPDATED',
        payload: expect.objectContaining({ tenantId: TENANT, updatedByUserId: ACTOR }),
      })
    );
  });

  it('archived in Hudu ⇒ stale mapping, document untouched', async () => {
    getArticlesMock.mockResolvedValue([article({ archived: true })]);
    getHuduKbMappingRowsMock.mockResolvedValue([mappingRow()]);

    const { syncHuduKbRealmCore } = await loadCore();
    const result = await syncHuduKbRealmCore(TENANT, ACTOR, CLIENT, { config: config('pull') });

    expect(result).toMatchObject({ state: 'ok', stale: 1 });
    expect(updateMetadataMock).toHaveBeenCalledWith(
      expect.anything(),
      TENANT,
      'kbmap-1',
      { stale: true },
      expect.any(String)
    );
    expect(updatedBlocks.length).toBe(0);
  });

  it('a vanished article flags the mapping stale and never deletes the document', async () => {
    getArticlesMock.mockResolvedValue([]);
    getHuduKbMappingRowsMock.mockResolvedValue([mappingRow()]);

    const { syncHuduKbRealmCore } = await loadCore();
    const result = await syncHuduKbRealmCore(TENANT, ACTOR, CLIENT, { config: config('pull') });

    expect(result).toMatchObject({ state: 'ok', stale: 1 });
  });

  it('an article already imported for ANOTHER Hudu KB is re-aligned, never imported twice', async () => {
    // The article now lives in this client's company; its link still names the
    // KB it used to live in (an article moved in Hudu, or a client re-mapped).
    getArticlesMock.mockResolvedValue([article({ content: '<p>Moved body.</p>' })]);
    getHuduKbMappingRowsMock.mockResolvedValue([mappingRow({ external_realm_id: '77' })]);
    documentRows = [
      { document_id: 'doc-1', document_name: 'VPN Setup Guide', updated_at: '2026-12-01T10:00:00.000Z' },
    ];
    blockRows = [{ document_id: 'doc-1', block_data: '[]', content_id: 'c-1' }];

    const { syncHuduKbRealmCore } = await loadCore();
    const result = await syncHuduKbRealmCore(TENANT, ACTOR, CLIENT, { config: config('pull') });

    // Treating it as unmapped created a SECOND document, then failed the link —
    // one orphan document per run, for ever.
    expect(result).toMatchObject({ state: 'ok', created: 0, updated: 1, failed: 0 });
    expect(createKbArticleMock).not.toHaveBeenCalled();
    expect(realignRealmMock).toHaveBeenCalledWith(expect.anything(), TENANT, 'kbmap-1', HUDU_COMPANY);
    // The realm-scoped query alone could not see that row, which is why the
    // fetched article ids are part of the lookup.
    expect(getHuduKbMappingRowsMock).toHaveBeenCalledWith(expect.anything(), TENANT, {
      realm: HUDU_COMPANY,
      articleIds: [5],
    });
  });

  it('a mapped document that was DELETED flags the link, it is not a failure', async () => {
    getArticlesMock.mockResolvedValue([article({ content: '<p>New body.</p>' })]);
    getHuduKbMappingRowsMock.mockResolvedValue([mappingRow()]);
    // The document the link names no longer exists.
    documentRows = [];

    const { syncHuduKbRealmCore } = await loadCore();
    const result = await syncHuduKbRealmCore(TENANT, ACTOR, CLIENT, { config: config('pull') });

    expect(result).toMatchObject({ state: 'ok', failed: 0, created: 0, stale: 1 });
    expect(createKbArticleMock).not.toHaveBeenCalled();
    expect(updateMetadataMock).toHaveBeenCalledWith(
      expect.anything(),
      TENANT,
      'kbmap-1',
      expect.objectContaining({ stale: true, alga_missing: true }),
      expect.any(String)
    );
  });

  it('announces the client association and drops the stale preview', async () => {
    getArticlesMock.mockResolvedValue([article()]);

    const { syncHuduKbRealmCore } = await loadCore();
    await syncHuduKbRealmCore(TENANT, ACTOR, CLIENT, { config: config('pull') });

    // Every other writer of document_associations publishes this; workflows and
    // automations subscribe to it.
    expect(publishWorkflowEventMock).toHaveBeenCalledWith(
      expect.objectContaining({
        eventType: 'DOCUMENT_ASSOCIATED',
        idempotencyKey: 'document_associated:assoc-1',
      })
    );
  });

  it('invalidates the cached preview of a document it rewrote', async () => {
    getArticlesMock.mockResolvedValue([article({ content: '<p>Updated body.</p>' })]);
    getHuduKbMappingRowsMock.mockResolvedValue([mappingRow()]);
    documentRows = [
      { document_id: 'doc-1', document_name: 'VPN Setup Guide', updated_at: '2026-12-01T10:00:00.000Z' },
    ];
    blockRows = [{ document_id: 'doc-1', block_data: '[]', content_id: 'c-1' }];

    const { syncHuduKbRealmCore } = await loadCore();
    await syncHuduKbRealmCore(TENANT, ACTOR, CLIENT, { config: config('pull') });

    // The preview is rendered from the block content; without this the old
    // thumbnail outlives the body it was rendered from.
    expect(previewCacheDeleteMock).toHaveBeenCalledWith('doc-1');
  });
});

describe('converting the documents imported before articles existed', () => {
  it('gives a linked /Hudu KB document the article it should have had, once', async () => {
    getHuduKbMappingRowsMock.mockResolvedValue([mappingRow()]);
    documentRows = [
      {
        document_id: 'doc-1',
        document_name: 'VPN Setup Guide',
        folder_path: '/Hudu KB',
        updated_at: '2026-12-02T10:00:00.000Z',
      },
    ];
    blockRows = [{ document_id: 'doc-1', block_data: JSON.stringify([{ type: 'paragraph' }]) }];
    // No article for it yet: that is what the conversion repairs.
    kbArticleRows = [];

    const { syncHuduKbRealmCore } = await loadCore();
    const first = await syncHuduKbRealmCore(TENANT, ACTOR, CLIENT, { config: config('pull') });

    expect(first).toMatchObject({ state: 'ok', converted: 1 });
    expect(createKbArticleForDocumentMock).toHaveBeenCalledWith(
      expect.anything(),
      { tenant: TENANT, userId: ACTOR },
      'doc-1',
      expect.objectContaining({
        title: 'VPN Setup Guide',
        status: 'draft',
        audience: 'internal',
        clientScope: 'restricted',
        clientIds: [CLIENT],
      })
    );
    // Content-free: a conversion is not an AlgaPSA edit, so nothing is written
    // to the body and nothing is sent to Hudu.
    expect(updatedBlocks).toEqual([]);
    expect(updateArticleMock).not.toHaveBeenCalled();
    expect(createArticleMock).not.toHaveBeenCalled();

    // Idempotent: the second run finds the article and converts nothing.
    createKbArticleForDocumentMock.mockClear();
    const second = await syncHuduKbRealmCore(TENANT, ACTOR, CLIENT, { config: config('pull') });
    expect(second).toMatchObject({ state: 'ok', converted: 0 });
    expect(createKbArticleForDocumentMock).not.toHaveBeenCalled();
  });

  it('leaves a dangling link alone (the document was deleted by hand)', async () => {
    getHuduKbMappingRowsMock.mockResolvedValue([
      mappingRow({ metadata: { alga_missing: true } }),
    ]);
    documentRows = [];

    const { syncHuduKbRealmCore } = await loadCore();
    const result = await syncHuduKbRealmCore(TENANT, ACTOR, CLIENT, { config: config('pull') });

    expect(result).toMatchObject({ state: 'ok', converted: 0, failed: 0 });
    expect(createKbArticleForDocumentMock).not.toHaveBeenCalled();
  });
});

describe('push', () => {
  const blockData = JSON.stringify([
    { type: 'heading', props: { level: 2 }, content: [{ type: 'text', text: 'Runbook', styles: {} }] },
    { type: 'paragraph', content: [{ type: 'text', text: 'Step one.', styles: {} }] },
  ]);

  it('updates the mapped Hudu article with serialized HTML', async () => {
    // A push run reads the realm's articles too; a mapping whose article is not
    // in that list is left alone (the write would 404).
    getArticlesMock.mockResolvedValue([article()]);
    getHuduKbMappingRowsMock.mockResolvedValue([mappingRow()]);
    documentRows = [
      { document_id: 'doc-1', document_name: 'Runbook', updated_at: '2026-12-05T10:00:00.000Z' },
    ];
    blockRows = [{ document_id: 'doc-1', block_data: blockData }];
    updateArticleMock.mockResolvedValue({ id: 5, name: 'Runbook', updated_at: 'x' });

    const { syncHuduKbRealmCore } = await loadCore();
    const result = await syncHuduKbRealmCore(TENANT, ACTOR, CLIENT, { config: config('push') });

    expect(result).toMatchObject({ state: 'ok', pushedUpdated: 1 });
    expect(updateArticleMock).toHaveBeenCalledWith(5, {
      name: 'Runbook',
      content: '<h2>Runbook</h2><p>Step one.</p>',
    });
  });

  it('creates a Hudu article for an unmapped folder document only when push_unmapped is on', async () => {
    documentRows = [
      {
        document_id: 'doc-2',
        document_name: 'New Runbook',
        folder_path: '/Hudu KB',
        updated_at: '2026-12-05T10:00:00.000Z',
      },
    ];
    // The folder scan keeps only documents associated with THIS client.
    associationRows = [{ document_id: 'doc-2', entity_type: 'client', entity_id: CLIENT }];
    blockRows = [{ document_id: 'doc-2', block_data: blockData }];
    createArticleMock.mockResolvedValue({ id: 99, name: 'New Runbook', updated_at: 'x' });

    const { syncHuduKbRealmCore } = await loadCore();

    const off = await syncHuduKbRealmCore(TENANT, ACTOR, CLIENT, { config: config('push') });
    expect(off).toMatchObject({ state: 'ok', pushedCreated: 0 });
    expect(createArticleMock).not.toHaveBeenCalled();

    const on = await syncHuduKbRealmCore(TENANT, ACTOR, CLIENT, {
      config: config('push', { push_unmapped: true }),
    });
    expect(on).toMatchObject({ state: 'ok', pushedCreated: 1 });
    expect(createArticleMock).toHaveBeenCalledWith({
      name: 'New Runbook',
      content: '<h2>Runbook</h2><p>Step one.</p>',
      company_id: 1,
    });
  });

  it('omits company_id when pushing to the central KB', async () => {
    documentRows = [
      {
        document_id: 'doc-3',
        document_name: 'MSP Playbook',
        folder_path: '/Hudu KB',
        updated_at: '2026-12-05T10:00:00.000Z',
      },
    ];
    blockRows = [{ document_id: 'doc-3', block_data: blockData }];
    createArticleMock.mockResolvedValue({ id: 100, name: 'MSP Playbook', updated_at: 'x' });

    const { syncHuduKbRealmCore } = await loadCore();
    await syncHuduKbRealmCore(TENANT, ACTOR, null, { config: config('push', { push_unmapped: true }) });

    expect(createArticleMock).toHaveBeenCalledWith({
      name: 'MSP Playbook',
      content: '<h2>Runbook</h2><p>Step one.</p>',
    });
  });

  it('never copies a CLIENT document into Hudu’s central KB', async () => {
    documentRows = [
      {
        document_id: 'doc-2',
        document_name: 'Acme VPN runbook',
        folder_path: '/Hudu KB',
        updated_at: '2026-12-05T10:00:00.000Z',
      },
    ];
    associationRows = [{ document_id: 'doc-2', entity_type: 'client', entity_id: CLIENT }];
    blockRows = [{ document_id: 'doc-2', block_data: blockData }];

    const { syncHuduKbRealmCore } = await loadCore();
    const result = await syncHuduKbRealmCore(TENANT, ACTOR, null, {
      config: config('push', { push_unmapped: true }),
    });

    // The central KB is shared across every client in Hudu; a client's own
    // documentation belongs to its company realm only.
    expect(result).toMatchObject({ state: 'ok', pushedCreated: 0 });
    expect(createArticleMock).not.toHaveBeenCalled();
  });

  it('never copies a TICKET-attached document into Hudu’s central KB', async () => {
    documentRows = [
      {
        document_id: 'doc-2',
        document_name: 'Acme firewall runbook',
        folder_path: '/Hudu KB',
        updated_at: '2026-12-05T10:00:00.000Z',
      },
    ];
    // createBlockDocument associates a new in-app document with the ONE entity
    // it was written from, so a runbook authored on a ticket carries a ticket
    // row and no client row at all. It is still that client's documentation.
    associationRows = [{ document_id: 'doc-2', entity_type: 'ticket', entity_id: 'ticket-7' }];
    blockRows = [{ document_id: 'doc-2', block_data: blockData }];

    const { syncHuduKbRealmCore } = await loadCore();
    const result = await syncHuduKbRealmCore(TENANT, ACTOR, null, {
      config: config('push', { push_unmapped: true }),
    });

    // Hudu's central KB is readable by every company in the instance, and
    // nothing in AlgaPSA can take the copy back. Withheld and counted.
    expect(result).toMatchObject({ state: 'ok', pushedCreated: 0, skipped: 1 });
    expect(createArticleMock).not.toHaveBeenCalled();
  });

  it('stops re-publishing an ALREADY LINKED client-owned document to the central KB', async () => {
    // A link made before the ownership rule existed (or a document that gained
    // a client association afterwards). The leak is not undoable from
    // AlgaPSA — the least it must do is stop happening again every run.
    getHuduKbMappingRowsMock.mockResolvedValue([
      mappingRow({ external_realm_id: 'global', alga_entity_id: 'doc-9' }),
    ]);
    documentRows = [
      { document_id: 'doc-9', document_name: 'Acme VPN runbook', updated_at: '2026-12-05T10:00:00.000Z' },
    ];
    associationRows = [{ document_id: 'doc-9', entity_type: 'asset', entity_id: 'asset-3' }];
    blockRows = [{ document_id: 'doc-9', block_data: blockData }];

    const { syncHuduKbRealmCore } = await loadCore();
    const result = await syncHuduKbRealmCore(TENANT, ACTOR, null, { config: config('push') });

    expect(result).toMatchObject({ state: 'ok', pushedUpdated: 0, skipped: 1 });
    expect(updateArticleMock).not.toHaveBeenCalled();
  });

  it('still pushes a genuinely tenant-level document to the central KB', async () => {
    documentRows = [
      {
        document_id: 'doc-3',
        document_name: 'MSP onboarding checklist',
        folder_path: '/Hudu KB',
        updated_at: '2026-12-05T10:00:00.000Z',
      },
    ];
    // A `user` association names no client, so the document belongs to nobody
    // in particular — exactly what the central KB is for.
    associationRows = [{ document_id: 'doc-3', entity_type: 'user', entity_id: ACTOR }];
    blockRows = [{ document_id: 'doc-3', block_data: blockData }];
    createArticleMock.mockResolvedValue({ id: 101, name: 'MSP onboarding checklist', updated_at: 'x' });

    const { syncHuduKbRealmCore } = await loadCore();
    const result = await syncHuduKbRealmCore(TENANT, ACTOR, null, {
      config: config('push', { push_unmapped: true }),
    });

    expect(result).toMatchObject({ state: 'ok', pushedCreated: 1 });
  });

  it('never creates a SECOND article for a document mapped in another realm', async () => {
    documentRows = [
      {
        document_id: 'doc-2',
        document_name: 'MSP Playbook',
        folder_path: '/Hudu KB',
        updated_at: '2026-12-05T10:00:00.000Z',
      },
    ];
    blockRows = [{ document_id: 'doc-2', block_data: blockData }];
    // Already linked to an article in company 7's KB.
    mappingRealmsMock.mockResolvedValue(new Map([['doc-2', '7']]));

    const { syncHuduKbRealmCore } = await loadCore();
    const result = await syncHuduKbRealmCore(TENANT, ACTOR, null, {
      config: config('push', { push_unmapped: true }),
    });

    expect(result).toMatchObject({ state: 'ok', pushedCreated: 0, skipped: 1 });
    expect(createArticleMock).not.toHaveBeenCalled();
  });

  it('ignores a document with no block content (a file upload, not an article)', async () => {
    documentRows = [
      {
        document_id: 'doc-4',
        document_name: 'invoice.pdf',
        folder_path: '/Hudu KB',
        updated_at: '2026-12-05T10:00:00.000Z',
        entity_type: 'client',
        entity_id: CLIENT,
      },
    ];
    blockRows = [];

    const { syncHuduKbRealmCore } = await loadCore();
    const result = await syncHuduKbRealmCore(TENANT, ACTOR, CLIENT, {
      config: config('push', { push_unmapped: true }),
    });

    expect(result).toMatchObject({ state: 'ok', pushedCreated: 0 });
    expect(createArticleMock).not.toHaveBeenCalled();
  });

  it('pushes a KB article restricted to EXACTLY this client', async () => {
    documentRows = [
      { document_id: 'doc-7', document_name: 'Client runbook', updated_at: '2026-12-05T10:00:00.000Z' },
    ];
    blockRows = [{ document_id: 'doc-7', block_data: blockData }];
    kbArticleRows = [
      { article_id: 'article-7', document_id: 'doc-7', status: 'published', client_scope: 'restricted' },
    ];
    kbArticleClientRows = [{ article_id: 'article-7', client_id: CLIENT }];
    associationRows = [{ document_id: 'doc-7', entity_type: 'client', entity_id: CLIENT }];
    createArticleMock.mockResolvedValue({ id: 310, name: 'Client runbook', updated_at: 'x' });

    const { syncHuduKbRealmCore } = await loadCore();
    const result = await syncHuduKbRealmCore(TENANT, ACTOR, CLIENT, {
      config: config('push', { push_unmapped: true }),
    });

    expect(result).toMatchObject({ state: 'ok', pushedCreated: 1 });
  });

  it('pushes an MSP-authored restricted article that has no client association', async () => {
    // The KB editor creates no `document_associations` row, so the restriction
    // is the only statement of who the article is for. Requiring an association
    // meant "push new articles" only ever pushed articles Hudu sent us first.
    documentRows = [
      { document_id: 'doc-7b', document_name: 'Written here', updated_at: '2026-12-05T10:00:00.000Z' },
    ];
    blockRows = [{ document_id: 'doc-7b', block_data: blockData }];
    kbArticleRows = [
      { article_id: 'article-7b', document_id: 'doc-7b', status: 'published', client_scope: 'restricted' },
    ];
    kbArticleClientRows = [{ article_id: 'article-7b', client_id: CLIENT }];
    associationRows = [];
    createArticleMock.mockResolvedValue({ id: 312, name: 'Written here', updated_at: 'x' });

    const { syncHuduKbRealmCore } = await loadCore();
    const result = await syncHuduKbRealmCore(TENANT, ACTOR, CLIENT, {
      config: config('push', { push_unmapped: true }),
    });

    expect(result).toMatchObject({ state: 'ok', pushedCreated: 1 });
  });

  it('withholds a restricted article associated with ANOTHER client', async () => {
    const otherClient = 'eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee';
    documentRows = [
      { document_id: 'doc-7c', document_name: 'Somebody else’s file', updated_at: '2026-12-05T10:00:00.000Z' },
    ];
    blockRows = [{ document_id: 'doc-7c', block_data: blockData }];
    kbArticleRows = [
      { article_id: 'article-7c', document_id: 'doc-7c', status: 'published', client_scope: 'restricted' },
    ];
    kbArticleClientRows = [{ article_id: 'article-7c', client_id: CLIENT }];
    associationRows = [{ document_id: 'doc-7c', entity_type: 'client', entity_id: otherClient }];

    const { syncHuduKbRealmCore } = await loadCore();
    const result = await syncHuduKbRealmCore(TENANT, ACTOR, CLIENT, {
      config: config('push', { push_unmapped: true }),
    });

    expect(result).toMatchObject({ state: 'ok', pushedCreated: 0 });
    expect(createArticleMock).not.toHaveBeenCalled();
  });

  it('never pushes an article restricted to SEVERAL clients into one company KB', async () => {
    const otherClient = 'dddddddd-dddd-dddd-dddd-dddddddddddd';
    documentRows = [
      { document_id: 'doc-8', document_name: 'Shared runbook', updated_at: '2026-12-05T10:00:00.000Z' },
    ];
    blockRows = [{ document_id: 'doc-8', block_data: blockData }];
    kbArticleRows = [
      { article_id: 'article-8', document_id: 'doc-8', status: 'published', client_scope: 'restricted' },
    ];
    kbArticleClientRows = [
      { article_id: 'article-8', client_id: CLIENT },
      { article_id: 'article-8', client_id: otherClient },
    ];
    associationRows = [{ document_id: 'doc-8', entity_type: 'client', entity_id: CLIENT }];

    const { syncHuduKbRealmCore } = await loadCore();
    const result = await syncHuduKbRealmCore(TENANT, ACTOR, CLIENT, {
      config: config('push', { push_unmapped: true }),
    });

    expect(result).toMatchObject({ state: 'ok', pushedCreated: 0 });
    expect(createArticleMock).not.toHaveBeenCalled();
  });

  it('never pushes an UNRESTRICTED article into one company KB', async () => {
    documentRows = [
      { document_id: 'doc-9', document_name: 'Everybody runbook', updated_at: '2026-12-05T10:00:00.000Z' },
    ];
    blockRows = [{ document_id: 'doc-9', block_data: blockData }];
    kbArticleRows = [
      { article_id: 'article-9', document_id: 'doc-9', status: 'published', client_scope: 'all' },
    ];
    associationRows = [{ document_id: 'doc-9', entity_type: 'client', entity_id: CLIENT }];

    const { syncHuduKbRealmCore } = await loadCore();
    const result = await syncHuduKbRealmCore(TENANT, ACTOR, CLIENT, {
      config: config('push', { push_unmapped: true }),
    });

    expect(result).toMatchObject({ state: 'ok', pushedCreated: 0 });
    expect(createArticleMock).not.toHaveBeenCalled();
  });

  it('does not push a DRAFT article unless drafts were asked for', async () => {
    documentRows = [
      { document_id: 'doc-10', document_name: 'Half-written runbook', updated_at: '2026-12-05T10:00:00.000Z' },
    ];
    blockRows = [{ document_id: 'doc-10', block_data: blockData }];
    kbArticleRows = [
      { article_id: 'article-10', document_id: 'doc-10', status: 'draft', client_scope: 'restricted' },
    ];
    kbArticleClientRows = [{ article_id: 'article-10', client_id: CLIENT }];
    associationRows = [{ document_id: 'doc-10', entity_type: 'client', entity_id: CLIENT }];
    createArticleMock.mockResolvedValue({ id: 311, name: 'Half-written runbook', updated_at: 'x' });

    const { syncHuduKbRealmCore } = await loadCore();
    const withoutDrafts = await syncHuduKbRealmCore(TENANT, ACTOR, CLIENT, {
      config: config('push', { push_unmapped: true }),
    });
    expect(withoutDrafts).toMatchObject({ state: 'ok', pushedCreated: 0 });
    expect(createArticleMock).not.toHaveBeenCalled();

    const withDrafts = await syncHuduKbRealmCore(TENANT, ACTOR, CLIENT, {
      config: config('push', { push_unmapped: true, include_drafts: true }),
    });
    expect(withDrafts).toMatchObject({ state: 'ok', pushedCreated: 1 });
  });

  it('ECHO SUPPRESSION: skips a document whose body equals our last push', async () => {
    const { huduPayloadHash } = await import('@ee/lib/integrations/hudu/syncFingerprint');
    const hash = huduPayloadHash({ name: 'Runbook', content: '<h2>Runbook</h2><p>Step one.</p>' });
    getHuduKbMappingRowsMock.mockResolvedValue([mappingRow({ metadata: { last_push_hash: hash } })]);
    documentRows = [
      { document_id: 'doc-1', document_name: 'Runbook', updated_at: '2026-12-05T10:00:00.000Z' },
    ];
    blockRows = [{ document_id: 'doc-1', block_data: blockData }];

    const { syncHuduKbRealmCore } = await loadCore();
    const result = await syncHuduKbRealmCore(TENANT, ACTOR, CLIENT, { config: config('push') });

    expect(result).toMatchObject({ state: 'ok', skipped: 1, pushedUpdated: 0 });
    expect(updateArticleMock).not.toHaveBeenCalled();
  });

  it('isolates a per-record Hudu failure and keeps going', async () => {
    getArticlesMock.mockResolvedValue([article()]);
    getHuduKbMappingRowsMock.mockResolvedValue([mappingRow()]);
    documentRows = [
      { document_id: 'doc-1', document_name: 'Runbook', updated_at: '2026-12-05T10:00:00.000Z' },
    ];
    blockRows = [{ document_id: 'doc-1', block_data: blockData }];
    updateArticleMock.mockRejectedValue(new Error('422 validation'));

    const { syncHuduKbRealmCore } = await loadCore();
    const result = await syncHuduKbRealmCore(TENANT, ACTOR, CLIENT, { config: config('push') });

    expect(result).toMatchObject({ state: 'ok', failed: 1 });
  });

  /**
   * The push has to read the column in BOTH stored shapes. Opening a synced
   * document in the collaborative editor rewrites `block_data` from a BlockNote
   * array to a ProseMirror document and persists it on open — no user edit.
   * While the push only understood the array, that rewrite turned the next run
   * into "PUT the customer's article with <p></p>", counted as pushedUpdated.
   */
  it('pushes the real body of a document the EDITOR rewrote to ProseMirror', async () => {
    const editorShape = JSON.stringify({
      type: 'doc',
      content: [
        { type: 'heading', attrs: { level: 2 }, content: [{ type: 'text', text: 'Runbook' }] },
        { type: 'paragraph', content: [{ type: 'text', text: 'Step one.' }] },
      ],
    });
    getArticlesMock.mockResolvedValue([article()]);
    getHuduKbMappingRowsMock.mockResolvedValue([mappingRow()]);
    documentRows = [
      { document_id: 'doc-1', document_name: 'Runbook', updated_at: '2026-12-05T10:00:00.000Z' },
    ];
    blockRows = [{ document_id: 'doc-1', block_data: editorShape }];
    updateArticleMock.mockResolvedValue({ id: 5, name: 'Runbook', updated_at: 'x' });

    const { syncHuduKbRealmCore } = await loadCore();
    const result = await syncHuduKbRealmCore(TENANT, ACTOR, CLIENT, { config: config('push') });

    expect(result).toMatchObject({ state: 'ok', pushedUpdated: 1 });
    expect(updateArticleMock).toHaveBeenCalledWith(5, {
      name: 'Runbook',
      content: '<h2>Runbook</h2><p>Step one.</p>',
    });
    // The exact destructive payload must never be what we send.
    expect(updateArticleMock).not.toHaveBeenCalledWith(5, {
      name: 'Runbook',
      content: '<p></p>',
    });
  });

  it('REFUSES to push a body it cannot read, leaving the article alone', async () => {
    getArticlesMock.mockResolvedValue([article()]);
    getHuduKbMappingRowsMock.mockResolvedValue([mappingRow()]);
    documentRows = [
      { document_id: 'doc-1', document_name: 'Runbook', updated_at: '2026-12-05T10:00:00.000Z' },
    ];
    blockRows = [{ document_id: 'doc-1', block_data: '<<not json at all>>' }];

    const { syncHuduKbRealmCore } = await loadCore();
    const result = await syncHuduKbRealmCore(TENANT, ACTOR, CLIENT, { config: config('push') });

    expect(updateArticleMock).not.toHaveBeenCalled();
    expect(result).toMatchObject({ state: 'ok', failed: 1, pushedUpdated: 0 });
    // Reported, not silent: the admin has to be able to see which document.
    expect((result as { issues: string[] }).issues.join(' ')).toContain('Runbook');
  });

  it('REFUSES to blank a Hudu article from a document with no content', async () => {
    getArticlesMock.mockResolvedValue([article()]);
    getHuduKbMappingRowsMock.mockResolvedValue([mappingRow()]);
    documentRows = [
      { document_id: 'doc-1', document_name: 'Runbook', updated_at: '2026-12-05T10:00:00.000Z' },
    ];
    blockRows = [{ document_id: 'doc-1', block_data: JSON.stringify({ type: 'doc', content: [] }) }];

    const { syncHuduKbRealmCore } = await loadCore();
    const result = await syncHuduKbRealmCore(TENANT, ACTOR, CLIENT, { config: config('push') });

    expect(updateArticleMock).not.toHaveBeenCalled();
    expect(result).toMatchObject({ state: 'ok', failed: 1, pushedUpdated: 0 });
  });

  /**
   * The guard used to test `blocks.length === 0`, which the one shape that
   * actually reaches it in production never satisfies. `blockNoteJsonToProsemirrorJson`
   * falls back to `emptyDoc()` — `{ type: 'doc', content: [{ type: 'paragraph' }] }`,
   * ONE empty paragraph — whenever it cannot read the stored blocks, and
   * CollaborativeEditor persists that on open. The push then read a single
   * empty block, serialized it to `<p>&nbsp;</p>`, and PUT that over the
   * customer's real article, counted as a successful update.
   */
  it('REFUSES to blank an article from the editor-emptied document shape', async () => {
    getArticlesMock.mockResolvedValue([article({ content: '<h2>Runbook</h2><p>Step one.</p>' })]);
    getHuduKbMappingRowsMock.mockResolvedValue([mappingRow()]);
    documentRows = [
      { document_id: 'doc-1', document_name: 'Runbook', updated_at: '2026-12-05T10:00:00.000Z' },
    ];
    // Byte-for-byte what packages/documents emptyDoc() stores.
    blockRows = [
      { document_id: 'doc-1', block_data: JSON.stringify({ type: 'doc', content: [{ type: 'paragraph' }] }) },
    ];
    updateArticleMock.mockResolvedValue({ id: 5, name: 'Runbook', updated_at: 'x' });

    const { syncHuduKbRealmCore } = await loadCore();
    const result = await syncHuduKbRealmCore(TENANT, ACTOR, CLIENT, { config: config('push') });

    expect(updateArticleMock).not.toHaveBeenCalled();
    expect(result).toMatchObject({ state: 'ok', failed: 1, pushedUpdated: 0 });
    expect((result as { issues: string[] }).issues.join(' ')).toContain('Runbook');
  });

  /** A whitespace-only body is the same loss by a different route. */
  it('REFUSES to blank an article from a whitespace-only document', async () => {
    getArticlesMock.mockResolvedValue([article({ content: '<p>Real content</p>' })]);
    getHuduKbMappingRowsMock.mockResolvedValue([mappingRow()]);
    documentRows = [
      { document_id: 'doc-1', document_name: 'Runbook', updated_at: '2026-12-05T10:00:00.000Z' },
    ];
    blockRows = [
      {
        document_id: 'doc-1',
        block_data: JSON.stringify([
          { type: 'paragraph', content: [{ type: 'text', text: '   ', styles: {} }] },
        ]),
      },
    ];
    updateArticleMock.mockResolvedValue({ id: 5, name: 'Runbook', updated_at: 'x' });

    const { syncHuduKbRealmCore } = await loadCore();
    const result = await syncHuduKbRealmCore(TENANT, ACTOR, CLIENT, { config: config('push') });

    expect(updateArticleMock).not.toHaveBeenCalled();
    expect(result).toMatchObject({ state: 'ok', failed: 1, pushedUpdated: 0 });
  });

  /**
   * The refusal must stay narrow: a document whose only block is an IMAGE has
   * no text at all, and blanking it would be the same data loss in reverse —
   * a legitimate body refused forever.
   */
  it('still pushes a document whose only block is an image', async () => {
    getArticlesMock.mockResolvedValue([article({ content: '<p>Real content</p>' })]);
    getHuduKbMappingRowsMock.mockResolvedValue([mappingRow()]);
    documentRows = [
      { document_id: 'doc-1', document_name: 'Runbook', updated_at: '2026-12-05T10:00:00.000Z' },
    ];
    blockRows = [
      {
        document_id: 'doc-1',
        block_data: JSON.stringify([
          { type: 'image', props: { url: 'https://hudu.example.com/a.png', caption: '' } },
        ]),
      },
    ];
    updateArticleMock.mockResolvedValue({ id: 5, name: 'Runbook', updated_at: 'x' });

    const { syncHuduKbRealmCore } = await loadCore();
    const result = await syncHuduKbRealmCore(TENANT, ACTOR, CLIENT, { config: config('push') });

    expect(result).toMatchObject({ state: 'ok', pushedUpdated: 1, failed: 0 });
  });

  it('still blanks an article whose Hudu body is already empty', async () => {
    // Nothing to protect here, so the refusal must not become a dead end.
    getArticlesMock.mockResolvedValue([article({ content: '<p>&nbsp;</p>' })]);
    getHuduKbMappingRowsMock.mockResolvedValue([mappingRow()]);
    documentRows = [
      { document_id: 'doc-1', document_name: 'Runbook', updated_at: '2026-12-05T10:00:00.000Z' },
    ];
    blockRows = [{ document_id: 'doc-1', block_data: '[]' }];
    updateArticleMock.mockResolvedValue({ id: 5, name: 'Runbook', updated_at: 'x' });

    const { syncHuduKbRealmCore } = await loadCore();
    const result = await syncHuduKbRealmCore(TENANT, ACTOR, CLIENT, { config: config('push') });

    expect(result).toMatchObject({ state: 'ok', pushedUpdated: 1 });
  });
});

describe('two_way newest-wins', () => {
  const blockData = JSON.stringify([
    { type: 'paragraph', content: [{ type: 'text', text: 'Alga body.', styles: {} }] },
  ]);

  /**
   * Metadata for a link that HAS synced before. The recorded timestamps only
   * count as history when a fingerprint went with them; a link that never
   * synced falls back to plain newest-wins (recordedSyncTimestamps).
   */
  const syncedMetadata = (at: string) => ({
    alga_updated_at: at,
    hudu_updated_at: at,
    last_pull_hash: 'prior-pull',
    last_push_hash: 'prior-push',
  });

  it('Hudu newer ⇒ the document is rewritten from Hudu', async () => {
    getArticlesMock.mockResolvedValue([article({ updated_at: '2026-12-05T10:00:00.000Z' })]);
    getHuduKbMappingRowsMock.mockResolvedValue([
      mappingRow({ metadata: syncedMetadata('2026-12-01T10:00:00.000Z') }),
    ]);
    documentRows = [
      { document_id: 'doc-1', document_name: 'VPN Setup Guide', updated_at: '2026-12-01T10:00:00.000Z' },
    ];
    blockRows = [{ document_id: 'doc-1', block_data: blockData }];

    const { syncHuduKbRealmCore } = await loadCore();
    const result = await syncHuduKbRealmCore(TENANT, ACTOR, CLIENT, { config: config('two_way') });

    expect(result).toMatchObject({ state: 'ok', updated: 1, pushedUpdated: 0 });
    expect(updateArticleMock).not.toHaveBeenCalled();
  });

  it('AlgaPSA newer ⇒ Hudu is rewritten from the document', async () => {
    getArticlesMock.mockResolvedValue([article({ updated_at: '2026-12-01T10:00:00.000Z' })]);
    getHuduKbMappingRowsMock.mockResolvedValue([
      mappingRow({ metadata: syncedMetadata('2026-12-01T10:00:00.000Z') }),
    ]);
    documentRows = [
      { document_id: 'doc-1', document_name: 'VPN Setup Guide', updated_at: '2026-12-05T10:00:00.000Z' },
    ];
    blockRows = [{ document_id: 'doc-1', block_data: blockData }];
    updateArticleMock.mockResolvedValue({ id: 5, name: 'VPN Setup Guide', updated_at: 'x' });

    const { syncHuduKbRealmCore } = await loadCore();
    const result = await syncHuduKbRealmCore(TENANT, ACTOR, CLIENT, { config: config('two_way') });

    expect(result).toMatchObject({ state: 'ok', pushedUpdated: 1, updated: 0 });
    expect(updatedBlocks.length).toBe(0);
  });

  it('the push does not re-assert what the pull just wrote in the SAME run', async () => {
    // Markup the serializer cannot reproduce verbatim, so the body we would
    // push back is not the body Hudu gave us: if the push reads the mapping as
    // it stood BEFORE the pull, it "sees" a local edit and overwrites the
    // untouched Hudu article with the degraded round trip.
    getArticlesMock.mockResolvedValue([
      article({ content: '<h1>Runbook</h1><div>Hudu body.</div>', updated_at: '2026-12-05T10:00:00.000Z' }),
    ]);
    getHuduKbMappingRowsMock.mockResolvedValue([
      mappingRow({ metadata: syncedMetadata('2026-12-01T10:00:00.000Z') }),
    ]);
    documentRows = [
      { document_id: 'doc-1', document_name: 'VPN Setup Guide', updated_at: '2026-12-01T10:00:00.000Z' },
    ];
    blockRows = [{ document_id: 'doc-1', block_data: blockData, content_id: 'c-1' }];

    const { syncHuduKbRealmCore } = await loadCore();
    const result = await syncHuduKbRealmCore(TENANT, ACTOR, CLIENT, { config: config('two_way') });

    expect(result).toMatchObject({ state: 'ok', updated: 1, pushedUpdated: 0 });
    expect(updateArticleMock).not.toHaveBeenCalled();
  });

  /** Both sides changed: the sync picks no winner and writes nothing. */
  it('both changed ⇒ parked as a conflict, and NOTHING is written', async () => {
    getArticlesMock.mockResolvedValue([article({ updated_at: '2026-12-04T10:00:00.000Z' })]);
    getHuduKbMappingRowsMock.mockResolvedValue([
      mappingRow({ metadata: syncedMetadata('2026-12-01T10:00:00.000Z') }),
    ]);
    documentRows = [
      { document_id: 'doc-1', document_name: 'VPN Setup Guide', updated_at: '2026-12-05T10:00:00.000Z' },
    ];
    blockRows = [{ document_id: 'doc-1', block_data: blockData }];
    updateArticleMock.mockResolvedValue({ id: 5, name: 'VPN Setup Guide', updated_at: 'x' });

    const { syncHuduKbRealmCore } = await loadCore();
    const result = await syncHuduKbRealmCore(TENANT, ACTOR, CLIENT, { config: config('two_way') });

    expect(result).toMatchObject({ state: 'ok', conflicts: 1, pushedUpdated: 0, updated: 0 });
    expect(updateArticleMock).not.toHaveBeenCalled();
    expect(updateMetadataMock).toHaveBeenCalledWith(
      expect.anything(),
      TENANT,
      'kbmap-1',
      expect.objectContaining({
        conflict: true,
        conflict_at: expect.any(String),
        conflict_alga_updated_at: '2026-12-05T10:00:00.000Z',
        conflict_hudu_updated_at: '2026-12-04T10:00:00.000Z',
      }),
      expect.any(String)
    );
  });

  it('a link already parked on a conflict is inert in both directions', async () => {
    getArticlesMock.mockResolvedValue([article({ updated_at: '2026-12-06T10:00:00.000Z' })]);
    getHuduKbMappingRowsMock.mockResolvedValue([
      mappingRow({
        metadata: {
          ...syncedMetadata('2026-12-01T10:00:00.000Z'),
          conflict: true,
          conflict_at: '2026-12-05T00:00:00.000Z',
        },
      }),
    ]);
    documentRows = [
      { document_id: 'doc-1', document_name: 'VPN Setup Guide', updated_at: '2026-12-07T10:00:00.000Z' },
    ];
    blockRows = [{ document_id: 'doc-1', block_data: blockData }];

    const { syncHuduKbRealmCore } = await loadCore();
    const result = await syncHuduKbRealmCore(TENANT, ACTOR, CLIENT, { config: config('two_way') });

    // Counted once for the record, not once per direction.
    expect(result).toMatchObject({ state: 'ok', conflicts: 1, updated: 0, pushedUpdated: 0 });
    expect(updateArticleMock).not.toHaveBeenCalled();
  });
});

describe('transport failure', () => {
  it('surfaces a typed error without throwing out of the core', async () => {
    getArticlesMock.mockRejectedValue(new Error('Hudu rate limit exceeded (429).'));
    const { syncHuduKbRealmCore } = await loadCore();
    expect(
      await syncHuduKbRealmCore(TENANT, ACTOR, CLIENT, { config: config('pull') })
    ).toMatchObject({ state: 'error' });
  });
});

/**
 * A bare "1 failed" on the card is a counter, not a diagnosis — it is how a KB
 * pull that failed on EVERY article read as a number rather than a bug. The run
 * reports WHICH record and why, bounded, with the developer noise stripped.
 */
describe('per-record issues', () => {
  it('names the article it could not pull, and keeps the reason readable', async () => {
    getArticlesMock.mockResolvedValue([article({ content: undefined })]);
    getArticleMock.mockRejectedValue(
      new Error(
        '(0 , react_js__[app-rsc]_node_modules_next_dist_server_route_modules.js:214:71) createContext is not a function\n    at HuduKbSyncCore (/app/server/.next/server/chunks/8181.js:12:9)'
      )
    );

    const { syncHuduKbRealmCore } = await loadCore();
    const result = (await syncHuduKbRealmCore(TENANT, ACTOR, CLIENT, {
      config: config('pull'),
    })) as { failed: number; issues: string[] };

    expect(result.failed).toBe(1);
    expect(result.issues).toHaveLength(1);
    expect(result.issues[0]).toContain('Hudu article "VPN Setup Guide"');
    expect(result.issues[0]).toContain('createContext is not a function');
    // No stack frame, no bundled module path, no chunk name.
    expect(result.issues[0]).not.toContain('\n');
    expect(result.issues[0]).not.toContain('.next');
    expect(result.issues[0]).not.toMatch(/\.js:\d+/);
  });

  it('reports a refused link instead of counting a silent failure', async () => {
    getArticlesMock.mockResolvedValue([article()]);
    setHuduKbMappingRowMock.mockResolvedValue({
      ok: false,
      code: 'external_taken',
      message: 'That Hudu article is already linked to another document.',
    });

    const { syncHuduKbRealmCore } = await loadCore();
    const result = (await syncHuduKbRealmCore(TENANT, ACTOR, CLIENT, {
      config: config('pull'),
    })) as { failed: number; issues: string[] };

    expect(result.failed).toBe(1);
    expect(result.issues).toEqual([
      'Hudu article "VPN Setup Guide": That Hudu article is already linked to another document.',
    ]);
  });

  it('bounds the list and says how many more there were', async () => {
    const { HUDU_KB_ISSUE_LIMIT } = await loadCore();
    const many = Array.from({ length: HUDU_KB_ISSUE_LIMIT + 3 }, (_, index) =>
      article({ id: 100 + index, name: `Doc ${index}`, content: undefined })
    );
    getArticlesMock.mockResolvedValue(many);
    getArticleMock.mockRejectedValue(new Error('Hudu returned 500.'));

    const { syncHuduKbRealmCore } = await loadCore();
    const result = (await syncHuduKbRealmCore(TENANT, ACTOR, CLIENT, {
      config: config('pull'),
    })) as { failed: number; issues: string[] };

    expect(result.failed).toBe(HUDU_KB_ISSUE_LIMIT + 3);
    expect(result.issues).toHaveLength(HUDU_KB_ISSUE_LIMIT + 1);
    expect(result.issues.at(-1)).toBe('…and 3 more records with problems (see the server log).');
  });
});
