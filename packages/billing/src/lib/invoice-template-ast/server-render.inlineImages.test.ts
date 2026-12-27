import { Readable } from 'node:stream';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { IUser, TemplateAst } from '@alga-psa/types';
import { TEMPLATE_AST_VERSION } from '@alga-psa/types';
import { evaluateTemplateAst } from './evaluator';
import { renderTemplateAstHtmlDocument } from './server-render';

const mocks = vi.hoisted(() => ({
  authorize: vi.fn(),
  stream: vi.fn(),
}));
vi.mock('@alga-psa/documents/actions/documentActions', () => ({
  getAuthorizedDocumentByFileId: mocks.authorize,
}));
vi.mock('@alga-psa/storage', () => ({
  StorageProviderFactory: { createProvider: async () => ({ getReadStream: mocks.stream }) },
}));
vi.mock('@alga-psa/db', () => ({
  withTransaction: async (knex: unknown, run: (trx: unknown) => Promise<unknown>) => run(knex),
  tenantDb: (_knex: unknown, tenant: string) => ({
    table: (name: string) => ({
      where: () => ({
        first: async () => {
          if (tenant !== 'tenant-a') return undefined;
          if (name === 'documents') return { document_id: 'document-a' };
          if (name === 'external_files') return {
            storage_path: 'sample.png', mime_type: 'image/png', file_size: 8,
          };
        },
      }),
    }),
  }),
}));

const source = '/api/documents/view/aaaa-1111';
const png = Buffer.from('89504e470d0a1a0a', 'hex');
const ast: TemplateAst = {
  kind: 'invoice-template-ast',
  version: TEMPLATE_AST_VERSION,
  layout: {
    id: 'root',
    type: 'document',
    children: [
      { id: 'logo', type: 'image', src: { type: 'literal', value: source } },
      { id: 'description', type: 'text', content: { type: 'literal', value: source } },
    ],
  },
};

describe('template document image authorization', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.stream.mockImplementation(async () => Readable.from([png]));
  });

  async function render(tenant: string, principal: IUser | 'service') {
    return renderTemplateAstHtmlDocument(ast, evaluateTemplateAst(ast, {}), {
      assets: { knex: {} as never, tenant, principal },
    });
  }

  it('resolves only authorized image nodes and preserves literal document URLs in text', async () => {
    const principal = { tenant: 'tenant-a', user_id: 'reader' } as IUser;
    mocks.authorize.mockResolvedValue({ document_id: 'document-a' });
    const html = await render('tenant-a', principal);
    expect(html).toContain(`data:image/png;base64,${png.toString('base64')}`);
    expect(html).toContain(source);
    expect(mocks.authorize).toHaveBeenCalledWith(expect.anything(), 'tenant-a', principal, 'aaaa-1111');
    expect(mocks.stream).toHaveBeenCalledTimes(1);
  });

  it('keeps denied, service-only and cross-tenant assets out of storage reads', async () => {
    mocks.authorize.mockResolvedValue(null);
    expect(await render('tenant-a', { tenant: 'tenant-a', user_id: 'reader' } as IUser)).not.toContain('data:image/png;base64,');
    expect(await render('tenant-a', 'service')).not.toContain('data:image/png;base64,');
    expect(await render('tenant-b', { tenant: 'tenant-b', user_id: 'reader' } as IUser)).not.toContain('data:image/png;base64,');
    expect(mocks.stream).not.toHaveBeenCalled();
  });
});
