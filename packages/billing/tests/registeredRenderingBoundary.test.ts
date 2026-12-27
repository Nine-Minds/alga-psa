import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { JSDOM } from 'jsdom';
import { PDFDocument } from 'pdf-lib';
import { TEMPLATE_AST_VERSION, type TemplateAst } from '@alga-psa/types';
import { evaluateTemplateAst } from '../src/lib/invoice-template-ast/evaluator';
import { renderTemplateAstHtmlDocument } from '../src/lib/invoice-template-ast/server-render';
import { browserPoolService } from '../src/services/browserPoolService';
import { renderHtmlToPdf } from '../src/services/labelPdfService';
import { renderRegisteredDocumentPdf } from '../src/services/registeredDocumentPdfService';

const fixtures = vi.hoisted(() => ({ ast: null as TemplateAst | null }));
vi.mock('@alga-psa/db', () => ({ createTenantKnex: async () => ({ knex: {} }) }));
vi.mock('../src/lib/adapters/tenantPartyAdapter', () => ({ fetchTenantParty: async () => null }));
vi.mock('../src/lib/document-templates/storage', () => ({
  fetchTenantDefaultTemplate: async () => ({ ast: fixtures.ast, templateId: 'fixture', version: 1 }),
}));

describe('label and registered-document Chromium renders', () => {
  let server: Server;
  let source: string;
  let requests = 0;
  const tile = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=', 'base64');

  beforeAll(async () => {
    server = createServer((_request, response) => {
      requests += 1;
      response.writeHead(200, { 'content-type': 'image/png' });
      response.end(tile);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    source = `http://127.0.0.1:${(server.address() as AddressInfo).port}/sample.png`;
    fixtures.ast = {
      kind: 'invoice-template-ast',
      version: TEMPLATE_AST_VERSION,
      layout: { id: 'root', type: 'document', children: [
        { id: 'heading', type: 'text', content: { type: 'literal', value: 'Return slip' } },
        { id: 'local', type: 'image', src: { type: 'literal', value: source } },
        { id: 'inline', type: 'image', src: { type: 'literal', value: `data:image/png;base64,${tile.toString('base64')}` } },
      ] },
    };
  });

  afterAll(async () => {
    await browserPoolService.cleanup();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it('prints both variants without any canary requests and fetches a permitted image through the injected resolver', async () => {
    const fetchAsset = vi.fn(async () => ({ bytes: tile, contentType: 'image/png' }));
    const label = await renderHtmlToPdf(
      `<p>Label</p><img src="https://assets.example/sample.png"><iframe src="${source}"></iframe>`,
      { format: 'A4', printBackground: true },
      { fetchAsset },
    );
    expect(fetchAsset).toHaveBeenCalledExactlyOnceWith('https://assets.example/sample.png', expect.any(Object));
    const { pdf, templateId } = await renderRegisteredDocumentPdf('tenant', 'rma-return-slip', {}, { principal: 'service' });
    expect(templateId).toBe('fixture');
    expect((await PDFDocument.load(label)).getPageCount()).toBe(1);
    expect((await PDFDocument.load(pdf)).getPageCount()).toBe(1);
    expect(requests).toBe(0);
  }, 60_000);
  it.each(['Invoice', 'Quote', 'Sales order'])('filters stored %s template sources before Chromium sees them', async (title) => {
    const inline = `data:image/png;base64,${tile.toString('base64')}`;
    const sources = [source, 'file:///sample.png', 'data:text/html;base64,SGVsbG8=', 'data:image/png;base64,???', inline];
    const ast: TemplateAst = {
      kind: 'invoice-template-ast',
      version: TEMPLATE_AST_VERSION,
      layout: {
        id: 'root', type: 'document',
        children: sources.map((value, index) => ({
          id: `image-${index}`, type: 'image', src: { type: 'literal', value },
        })),
      },
    };
    const html = await renderTemplateAstHtmlDocument(ast, evaluateTemplateAst(ast, {}), { title });
    const document = new JSDOM(html).window.document;
    expect(Array.from(document.images, (image) => image.getAttribute('src'))).toEqual([inline]);
    const pdf = await renderHtmlToPdf(html, { format: 'A4' }, { remoteAssets: 'block' });
    expect((await PDFDocument.load(pdf)).getPageCount()).toBe(1);
    expect(requests).toBe(0);
  }, 60_000);

});
