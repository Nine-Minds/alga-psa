import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { TEMPLATE_AST_VERSION, type TemplateAst } from '@alga-psa/types';
import type { SafeRequestFn } from '@alga-psa/core/net/safeFetch';
import { JSDOM } from 'jsdom';
import sharp from 'sharp';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import * as templateRenderer from '../src/lib/invoice-template-ast/server-render';
import { browserPoolService } from '../src/services/browserPoolService';
import { renderHtmlToPdf } from '../src/services/labelPdfService';
import { PDFGenerationService } from '../src/services/pdfGenerationService';
import { renderRegisteredDocumentPdf } from '../src/services/registeredDocumentPdfService';

const fixtures = vi.hoisted(() => ({
  ast: null as TemplateAst | null,
  request: vi.fn<SafeRequestFn>(),
}));
vi.mock('@alga-psa/core/net/safeFetch', async (importOriginal) => {
  const real = await importOriginal<typeof import('@alga-psa/core/net/safeFetch')>();
  return {
    ...real,
    fetchPublicBytes: (url: string, options: Parameters<typeof real.fetchPublicBytes>[1]) =>
      real.fetchPublicBytes(url, {
        ...options,
        lookup: async () => [{ address: '93.184.216.34', family: 4 }],
        request: fixtures.request,
      }),
  };
});
vi.mock('@alga-psa/db', () => ({
  createTenantKnex: async () => ({ knex: {} }),
  runWithTenant: async (_tenant: string, run: () => unknown) => run(),
}));
vi.mock('../src/lib/adapters/tenantPartyAdapter', () => ({ fetchTenantParty: async () => null }));
vi.mock('../src/lib/document-templates/storage', () => ({
  fetchTenantDefaultTemplate: async () => ({ ast: fixtures.ast, templateId: 'fixture', version: 1 }),
}));
vi.mock('../src/lib/adapters/invoiceAdapters', () => ({
  mapDbInvoiceToWasmViewModel: (invoice: Record<string, unknown>) => invoice,
}));
vi.mock('../src/lib/adapters/invoiceAdapters.server', () => ({
  enrichInvoiceViewModelWithLocations: async () => undefined,
}));
vi.mock('../src/lib/adapters/quoteAdapters', () => ({
  mapDbQuoteToViewModel: async () => ({ quote_number: 'Quote fixture' }),
}));
vi.mock('../src/lib/adapters/salesOrderAdapters', () => ({
  mapDbSalesOrderToViewModel: async () => ({ so_number: 'Sales order fixture' }),
}));
vi.mock('../src/services/quoteLineImageService', () => ({
  attachQuoteLineImages: async () => undefined,
}));
vi.mock('../src/lib/quote-template-ast/templateSelection', () => ({
  resolveQuoteTemplateAst: async () => ({ templateAst: fixtures.ast, templateId: 'fixture' }),
}));
vi.mock('../src/lib/sales-order-template-ast/templateSelection', () => ({
  resolveSalesOrderTemplateAst: async () => ({ ast: fixtures.ast, templateId: 'fixture', templateVersion: 1 }),
}));

const canaryText = 'Local render canary 7391';
const publicBase = 'https://assets.example';
const publicImage = `${publicBase}/image.png`;
const originalRender = templateRenderer.renderTemplateAstHtmlDocument;

function inspectPdf(pdf: Buffer, visibleText: string, expectedImageWidths: number[]) {
  const dir = mkdtempSync(join(tmpdir(), 'render-boundary-'));
  try {
    const file = join(dir, 'render.pdf');
    writeFileSync(file, pdf);
    const text = execFileSync('pdftotext', [file, '-'], { encoding: 'utf8' });
    expect(text).toContain(visibleText);
    expect(text).not.toContain(canaryText);
    const images = execFileSync('pdfimages', ['-list', file], { encoding: 'utf8' });
    const widths = images.trim().split('\n').slice(2)
      .map(line => line.trim().split(/\s+/))
      .filter(columns => columns[2] === 'image')
      .map(columns => Number(columns[3]));
    expect(widths.sort((a, b) => a - b)).toEqual(expectedImageWidths);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function astFor(text: string, sources: string[]): TemplateAst {
  return {
    kind: 'invoice-template-ast',
    version: TEMPLATE_AST_VERSION,
    layout: { id: 'root', type: 'document', children: [
      { id: 'heading', type: 'text', content: { type: 'path', path: text } },
      ...sources.map((value, index) => ({
        id: `image-${index}`, type: 'image' as const, src: { type: 'literal' as const, value },
      })),
    ] },
  };
}

describe('production Chromium render boundaries', () => {
  let server: Server;
  let localOrigin: string;
  let requests: string[];
  let tile: Buffer;
  let inlineImages: string[];

  beforeAll(async () => {
    const makeTile = (width: number) => sharp({
      create: { width, height: 2, channels: 3, background: '#234abc' },
    });
    tile = await makeTile(6).png().toBuffer();
    inlineImages = await Promise.all((['png', 'jpeg', 'gif', 'webp'] as const).map(async (format, index) =>
      `data:image/${format};base64,${(await makeTile(index + 2).toFormat(format).toBuffer()).toString('base64')}`,
    ));
    server = createServer((request, response) => {
      requests.push(request.url ?? '');
      response.writeHead(200, { 'content-type': 'text/html' });
      response.end(`<p>${canaryText}</p>`);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    localOrigin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  beforeEach(() => {
    requests = [];
    fixtures.request.mockReset();
    const redirects = new Map([
      ['/redirect-local', `${localOrigin}/redirect.png`],
      ['/redirect-private', 'http://10.0.0.1/image.png'],
      ['/redirect-metadata', 'http://169.254.169.254/image.png'],
      ['/redirect-link-local', 'http://169.254.1.4/image.png'],
      ['/chain', `${publicBase}/redirect-local`],
    ]);
    fixtures.request.mockImplementation(async ({ url }) => {
      expect(url.origin).toBe(publicBase);
      const location = redirects.get(url.pathname);
      if (location) return { status: 302, headers: { location }, body: Readable.from([]), destroy: () => undefined };
      expect(url.href).toBe(publicImage);
      return { status: 200, headers: { 'content-type': 'image/png' }, body: Readable.from([tile]), destroy: () => undefined };
    });
  });

  afterEach(() => { vi.restoreAllMocks(); });

  afterAll(async () => {
    await browserPoolService.cleanup();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  function resourceFixture() {
    return `<img src="${localOrigin}/image.png" alt="">
      <style>.sample { background-image: url("${localOrigin}/style.png"); }</style>
      <div class="sample" style="width:20px;height:20px"></div>
      <iframe src="${localOrigin}/frame"></iframe>
      <script src="${localOrigin}/script.js"></script>`;
  }

  it('prints a label with its allowed image and no output from blocked resources', async () => {
    const label = await renderHtmlToPdf(
      `<p>Label fixture</p><img src="${publicImage}" alt="">${resourceFixture()}`,
      { format: 'A4', printBackground: true },
    );
    inspectPdf(label, 'Label fixture', [6]);
    expect(fixtures.request.mock.calls.map(([{ url }]) => url.href)).toEqual([publicImage]);
    expect(requests).toEqual([]);
  }, 60_000);

  it('prints a registered document with the public image inlined and keeps the final PDF boundary closed', async () => {
    fixtures.ast = astFor('heading', [publicImage, `${localOrigin}/stored-image.png`]);
    // Exercise the renderer's final HTML boundary with a fixture that the AST
    // cannot express, while retaining actual template evaluation and image resolution.
    vi.spyOn(templateRenderer, 'renderTemplateAstHtmlDocument').mockImplementation(async (...args) => {
      const html = await originalRender(...args);
      expect(Array.from(new JSDOM(html).window.document.images, image => image.getAttribute('src')))
        .toEqual([`data:image/png;base64,${tile.toString('base64')}`]);
      return html.replace('</body>', `${resourceFixture()}</body>`);
    });
    const result = await renderRegisteredDocumentPdf('tenant', 'rma-return-slip', { heading: 'Return slip fixture' }, { principal: 'service' });
    expect(result.templateId).toBe('fixture');
    inspectPdf(result.pdf, 'Return slip fixture', [6]);
    expect(fixtures.request.mock.calls.map(([{ url }]) => url.href)).toEqual([publicImage]);
    expect(requests).toEqual([]);
  }, 60_000);

  it.each([
    { options: { invoiceId: 'invoice', templateId: 'fixture', includeLicenceBreakdownAppendix: false }, binding: 'invoice_number', text: 'Invoice fixture' },
    { options: { quoteId: 'quote' }, binding: 'quote_number', text: 'Quote fixture' },
    { options: { salesOrderId: 'sales-order' }, binding: 'so_number', text: 'Sales order fixture' },
  ])('filters stored image sources when generating $text', async ({ options, binding, text }) => {
    const redirects = ['redirect-local', 'redirect-private', 'redirect-metadata', 'redirect-link-local', 'chain'];
    fixtures.ast = astFor(binding, [
      `${localOrigin}/image.png`, 'http://10.0.0.1/image.png',
      'http://169.254.169.254/image.png', 'http://169.254.1.4/image.png',
      ...redirects.map(path => `${publicBase}/${path}`), publicImage,
      'file:///sample.png', 'javascript:void(0)', 'data:text/html;base64,SGVsbG8=',
      'data:image/png;base64,???', 'data:image/png;base64,SGVsbG8=', ...inlineImages,
    ]);
    const service = new PDFGenerationService('tenant');
    if (options.invoiceId) {
      // Supply stored invoice data and the selected template, then run the production invoice renderer.
      vi.spyOn(service as any, 'getInvoiceForRendering').mockResolvedValue({ invoice_number: text });
      vi.spyOn(service as any, 'getInvoiceTemplates').mockResolvedValue([
        { template_id: 'fixture', templateAst: fixtures.ast },
      ]);
    }
    const render = vi.spyOn(templateRenderer, 'renderTemplateAstHtmlDocument');
    const pdf = await service.generatePDF({ ...options, userId: 'fixture-user' });
    expect(render).toHaveBeenCalledOnce();
    const html = await render.mock.results[0].value;
    expect(Array.from(new JSDOM(html).window.document.images, image => image.getAttribute('src')))
      .toEqual([`data:image/png;base64,${tile.toString('base64')}`, ...inlineImages]);
    inspectPdf(pdf, text, [2, 3, 4, 5, 6]);
    expect(fixtures.request.mock.calls.map(([{ url }]) => url.href))
      .toEqual([...redirects.map(path => `${publicBase}/${path}`), `${publicBase}/redirect-local`, publicImage]);
    expect(requests).toEqual([]);
  }, 60_000);
});
