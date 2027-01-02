/**
 * GET /api/documents/download/{fileId}: the original-file branch must read with
 * { allowServiceRequestCommentAttachments: true }, as downloadDocument() does. A service-request
 * comment attachment that canReadDocument allows only under that option must be served (200), not
 * 404. The export branches (markdown, pdf) stay without the option, as on main.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

type ReadOptions = { allowServiceRequestCommentAttachments?: boolean } | undefined;
const DOC = { document_id: 'doc-1', document_name: 'note.pdf', file_id: 'file-1' };

const mocks = vi.hoisted(() => ({
  canReadDocument: vi.fn(),
  byId: vi.fn(),
  byFileId: vi.fn(),
  serve: vi.fn(),
}));

vi.mock('@/lib/api/coManagedWorkspaceDenial', () => ({ coManagedWorkspaceDenial: async () => null }));
vi.mock('@alga-psa/documents/lib/documentPermissions', () => ({ canReadDocument: mocks.canReadDocument }));
vi.mock('server/src/lib/db', () => ({ createTenantKnex: async () => ({ knex: {} }) }));
vi.mock('server/src/lib/models/documentBlockContent', () => ({ default: {} }));
vi.mock('marked', () => ({ marked: { parse: () => '' } }));
vi.mock('@alga-psa/formatting/blocknoteUtils', () => ({ convertBlockContentToMarkdown: () => '' }));
vi.mock('@alga-psa/core/logger', () => ({ default: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock('@alga-psa/documents/actions/documentActions', () => ({
  getAuthorizedDocumentById: mocks.byId,
  getAuthorizedDocumentByFileId: mocks.byFileId,
}));
vi.mock('@alga-psa/billing/services', () => ({ createPDFGenerationService: () => ({}) }));
vi.mock('@alga-psa/storage/StorageService', () => ({ StorageService: {} }));
vi.mock('@alga-psa/db', () => ({
  tenantDb: vi.fn(),
  withTransaction: async (_knex: unknown, fn: (trx: unknown) => unknown) => fn({}),
  runWithTenant: async (_tenant: string, fn: () => unknown) => fn(),
}));
vi.mock('@/lib/api/documentRoutePrincipal', () => ({
  resolveDocumentRoutePrincipal: async () => ({ ok: true, tenant: 't1', user: { user_id: 'portal-user' } }),
}));
vi.mock('@/lib/api/serveDocumentFile', () => ({ serveDocumentFile: mocks.serve }));
vi.mock('@alga-psa/documents/lib/documentMarkdownExport', () => ({ buildDocumentMarkdown: () => '' }));
vi.mock('@alga-psa/shared/lib/invoiceDocumentAuthorization', () => ({ isHiddenInvoiceDocument: async () => false }));

const { GET } = await import('../../../app/api/documents/download/[fileId]/route');

const call = (query = '') =>
  GET(new NextRequest(`http://localhost/api/documents/download/file-1${query}`), {
    params: Promise.resolve({ fileId: 'file-1' }),
  });

beforeEach(() => {
  vi.clearAllMocks();
  // Mirrors a service-request comment attachment: readable only under the option.
  const gate = async (_u: unknown, _id: string, options?: ReadOptions) =>
    options?.allowServiceRequestCommentAttachments === true;
  mocks.canReadDocument.mockImplementation(gate);
  mocks.byId.mockImplementation(async (_t: unknown, _tn: string, _u: unknown, _id: string, options?: ReadOptions) =>
    options?.allowServiceRequestCommentAttachments === true ? DOC : null);
  mocks.byFileId.mockImplementation(async (_t: unknown, _tn: string, _u: unknown, _id: string, options?: ReadOptions) =>
    options?.allowServiceRequestCommentAttachments === true ? DOC : null);
  mocks.serve.mockResolvedValue(new Response('bytes', { status: 200 }));
});

describe('download/{fileId} service-request comment attachments', () => {
  it('serves the original file (200) when the lookup by document id needs the option', async () => {
    const res = await call();
    expect(res.status).toBe(200);
    expect(mocks.canReadDocument).toHaveBeenCalledWith(expect.anything(), 'file-1', { allowServiceRequestCommentAttachments: true });
    expect(mocks.byId).toHaveBeenCalledWith(expect.anything(), 't1', expect.anything(), 'file-1', { allowServiceRequestCommentAttachments: true });
    expect(mocks.serve).toHaveBeenCalledOnce();
  });

  it('passes the option to the file-id lookup too', async () => {
    mocks.byId.mockResolvedValue(null);
    const res = await call();
    expect(res.status).toBe(200);
    expect(mocks.byFileId).toHaveBeenCalledWith(expect.anything(), 't1', expect.anything(), 'file-1', { allowServiceRequestCommentAttachments: true });
  });

  it('keeps the export branches without the option (403 for such an attachment)', async () => {
    for (const format of ['markdown', 'pdf']) {
      const res = await call(`?format=${format}`);
      expect(res.status).toBe(403);
    }
    expect(mocks.serve).not.toHaveBeenCalled();
  });
});
