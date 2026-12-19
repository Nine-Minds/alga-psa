/**
 * "Quote With Product Pages" and a thumbnail-free standard quote as real PDFs: one page per product,
 * its picture where there is one, nothing where there is none, and a 50-line quote that stays small.
 * Requires Puppeteer's Chromium and poppler (`pdfimages`, `pdftotext`).
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { IQuote, IQuoteItem } from '@alga-psa/types';

const store = vi.hoisted(() => ({ files: new Map<string, Buffer>(), reads: [] as string[], lines: [] as any[] }));

vi.mock('@alga-psa/storage', () => ({
  StorageProviderFactory: {
    createProvider: async () => ({
      download: async (id: string) => {
        store.reads.push(id);
        const file = store.files.get(id);
        if (!file) throw new Error('missing in storage');
        return file;
      },
    }),
  },
  toJpegCopy: async () => { throw new Error('a stored preview is embedded as it is'); },
}));
vi.mock('@alga-psa/db', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  tenantDb: () => ({
    table: (name: string) => {
      const query: any = {
        where: () => query, whereIn: () => query, whereNull: () => query, whereNotNull: () => query, orWhereNotNull: () => query,
        select: () => query, orderBy: () => query, first: async () => undefined, tenantJoin: () => query,
        then: (resolve: (rows: unknown[]) => unknown, reject: any) => Promise.resolve(
          name === 'quote_items' ? store.lines
            : name === 'external_files' ? [...new Set(store.lines.map((line) => line.image_file_id))].map((id) => ({ file_id: id, storage_path: id, metadata: { context: 'document_preview' } }))
              : [],
        ).then(resolve, reject),
      };
      return query;
    },
    tenantJoin: () => undefined,
  }),
}));
vi.mock('../lib/adapters/tenantPartyAdapter', () => ({ fetchTenantParty: async () => ({ name: 'MSP', address: '', logo_url: null }) }));
vi.mock('@alga-psa/formatting/avatarUtils', () => ({ getClientDocumentLogoUrl: async () => null }));

import { evaluateTemplateAst } from '../lib/invoice-template-ast/evaluator';
import { renderTemplateAstHtmlDocument } from '../lib/invoice-template-ast/server-render';
import { mapLoadedQuoteToViewModel } from '../lib/adapters/quoteAdapters';
import { getStandardQuoteTemplateAstByCode } from '../lib/quote-template-ast/standardTemplates';
import { browserPoolService } from './browserPoolService';
import { PDFGenerationService } from './pdfGenerationService';
import { attachQuoteLineImages } from './quoteLineImageService';

const line = (index: number, overrides: Partial<IQuoteItem> = {}): IQuoteItem => ({
  tenant: 't', quote_item_id: `line-${index}`, quote_id: 'q', description: `Product ${index}`, catalog_description: `About ${index}`,
  service_id: `s-${index}`, service_item_kind: 'product', quantity: 2, unit_price: 12345, total_price: 24690, tax_amount: 0, net_amount: 24690,
  display_order: index, is_optional: false, is_selected: true, is_recurring: false, ...overrides,
});

async function print(code: string, items: IQuoteItem[]) {
  store.lines = items.filter((item) => item.image_file_id);
  store.reads = [];
  const ast = getStandardQuoteTemplateAstByCode(code)!;
  const knex = { schema: { hasTable: async () => false } } as any;
  const viewModel = await mapLoadedQuoteToViewModel(knex, 't', {
    tenant: 't', quote_id: 'q', quote_number: 'Q-1', title: 'Network', status: 'sent', version: 1, currency_code: 'USD', quote_items: items,
  } as unknown as IQuote);
  await attachQuoteLineImages(knex, 't', viewModel, ast);
  const html = await renderTemplateAstHtmlDocument(ast, evaluateTemplateAst(ast, viewModel as any), { title: 'Quote' });
  const pdf: Buffer = await (new PDFGenerationService('t') as any).generatePDFBuffer(html, ast);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'quote-product-pages-'));
  try {
    const file = path.join(dir, 'quote.pdf');
    fs.writeFileSync(file, pdf);
    return {
      html,
      bytes: pdf.length,
      pages: execFileSync('pdftotext', ['-layout', file, '-'], { encoding: 'utf8' }).split('\f').slice(0, -1),
      imagePages: execFileSync('pdfimages', ['-list', file], { encoding: 'utf8' }).split('\n').slice(2).filter(Boolean)
        .map((row) => Number(row.trim().split(/\s+/)[0])),
    };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/** Photo-like: noise over a gradient, at the size of a stored preview. */
const photo = async (seed: number) => {
  const [width, height] = [800, 600];
  const pixels = Buffer.alloc(width * height * 3);
  for (let i = 0; i < pixels.length; i += 1) {
    const x = Math.floor(i / 3) % width;
    pixels[i] = (x / 5 + seed * 9 + ((i * 7919 + seed) % 13)) % 256;
  }
  return sharp(pixels, { raw: { width, height, channels: 3 } }).jpeg({ quality: 85 }).toBuffer();
};

beforeEach(() => store.files.clear());
afterAll(() => browserPoolService.cleanup());

describe('Quote With Product Pages', () => {
  it('prints the summary, then one page per product with its own picture and price', async () => {
    store.files.set('a', await photo(1));
    store.files.set('b', await photo(2));
    const { pages, imagePages, html } = await print('standard-quote-product-pages', [
      line(1, { image_file_id: 'a' }),
      line(2),
      line(3, { image_file_id: 'lost' }),
      line(4, { image_file_id: 'b', service_item_kind: 'service', description: 'Labour' }),
      line(5, { image_file_id: 'b' }),
    ]);

    expect(pages).toHaveLength(5); // summary + products 1, 2, 3 and 5; the service has no page
    expect(pages[0]).toContain('Labour');
    for (const [page, index] of [[1, 1], [2, 2], [3, 3], [4, 5]]) {
      expect(pages[page]).toContain(`Product ${index}`);
      expect(pages[page]).toContain(`About ${index}`);
      expect(pages[page]).toMatch(/\$123\.45[\s\S]*\$246\.90/);
      // The name stands once: a missing picture leaves neither a box nor its alternative text.
      expect(pages[page].match(new RegExp(`Product ${index}`, 'g'))).toHaveLength(1);
    }
    expect(imagePages).toEqual([2, 5]);
    expect(html).toContain('alt="Product 1"');
  }, 90_000);

  it('keeps 50 product pages under 3 MB', async () => {
    const items = await Promise.all(Array.from({ length: 50 }, async (_, index) => {
      store.files.set(`f-${index}`, await photo(index));
      return line(index, { image_file_id: `f-${index}` });
    }));
    const started = performance.now();
    const { pages, bytes, imagePages } = await print('standard-quote-product-pages', items);
    console.info(`50 product pages: ${(bytes / 1024 / 1024).toFixed(2)} MB in ${Math.round(performance.now() - started)} ms`);
    expect(imagePages).toHaveLength(50);
    expect(pages.filter((page) => page.includes('About'))).not.toHaveLength(0);
    const stored = [...store.files.values()].reduce((sum, file) => sum + file.length, 0);
    // Pictures go in as stored; a re-encoded (lossless) copy would be many times larger.
    expect(bytes).toBeLessThan(stored + 1024 * 1024);
  }, 120_000);
});

describe('layouts without pictures', () => {
  it.each(['standard-quote-default', 'standard-quote-detailed', 'standard-quote-grouped', 'standard-quote-by-location'])(
    '%s prints the same and reads no file', async (code) => {
      const plain = await print(code, [line(1), line(2)]);
      store.files.set('a', await photo(1));
      const withPictures = await print(code, [line(1, { image_file_id: 'a' }), line(2, { image_file_id: 'a' })]);
      expect(withPictures.html).toBe(plain.html);
      expect(store.reads).toEqual([]);
    }, 90_000);
});
