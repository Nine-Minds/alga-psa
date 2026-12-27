/**
 * Pictures from Documents on a printed quote or invoice, checked on a real PDF: an image we can read
 * is on the page whatever form its address takes, and one we cannot is absent, with no alt text left
 * behind. Requires Puppeteer's Chromium and poppler (`pdfimages`, `pdftotext`).
 */
import { Readable } from 'node:stream';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { TEMPLATE_AST_VERSION, type TemplateAst } from '@alga-psa/types';

const files = vi.hoisted(() => new Map<string, { mime_type: string; bytes: Buffer }>());
const warn = vi.hoisted(() => vi.fn());

vi.mock('@alga-psa/core/logger', () => ({
  default: { warn, info: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

vi.mock('@alga-psa/storage', () => ({
  StorageProviderFactory: {
    createProvider: async () => ({ getReadStream: async (fileId: string) => Readable.from([files.get(fileId)!.bytes]) }),
  },
}));
vi.mock('@alga-psa/db', () => ({
  tenantDb: () => ({
    table: (name: string) => ({
      where: ({ file_id, entity_type }: { file_id?: string; entity_type?: string }) => ({
        first: async () => {
          if (name === 'documents' || (name === 'document_associations' && entity_type === 'tenant')) return { document_id: 'logo' };
          if (name !== 'external_files' || !file_id) return undefined;
          const file = files.get(file_id);
          return file && { storage_path: file_id, mime_type: file.mime_type, file_size: file.bytes.length };
        },
      }),
    }),
  }),
}));

import { evaluateTemplateAst } from '../lib/invoice-template-ast/evaluator';
import { renderTemplateAstHtmlDocument } from '../lib/invoice-template-ast/server-render';
import { browserPoolService } from './browserPoolService';
import { PDFGenerationService } from './pdfGenerationService';

const HOST = 'https://app.example.test';
const view = (fileId: string) => `/api/documents/view/${fileId}`;

const templateWith = (sources: string[]): TemplateAst => ({
  kind: 'invoice-template-ast',
  version: TEMPLATE_AST_VERSION,
  layout: {
    id: 'root',
    type: 'document',
    children: [
      { id: 'heading', type: 'text', content: { type: 'literal', value: 'Quote body' } } as any,
      ...sources.map((value, index) => ({
        id: `image-${index}`,
        type: 'image',
        src: { type: 'literal', value },
        alt: { type: 'literal', value: `alt-text-${index}` },
        style: { inline: { width: '80px' } },
      })) as any[],
    ],
  },
});

/** The distinct pictures in the PDF, as widths in pixels, and its words. */
async function print(sources: string[]): Promise<{ widths: number[]; text: string }> {
  const ast = templateWith(sources);
  const html = await renderTemplateAstHtmlDocument(ast, evaluateTemplateAst(ast, {}), { assets: { knex: {} as never, tenant: 'tenant-1', principal: 'service' } });
  const pdf: Buffer = await (new PDFGenerationService('tenant-1') as any).generatePDFBuffer(html, ast);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'document-images-pdf-'));
  try {
    const pdfPath = path.join(dir, 'document.pdf');
    fs.writeFileSync(pdfPath, pdf);
    const rows = execFileSync('pdfimages', ['-list', pdfPath], { encoding: 'utf8' }).split('\n').slice(2).filter(Boolean);
    return {
      widths: rows
        .map((row) => row.trim().split(/\s+/))
        .filter((columns) => columns[2] === 'image')
        .map((columns) => Number(columns[3]))
        .sort((a, b) => a - b),
      text: execFileSync('pdftotext', [pdfPath, '-'], { encoding: 'utf8' }),
    };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const picture = (width: number, format: 'png' | 'jpeg') =>
  sharp({ create: { width, height: 60, channels: 3, background: { r: 200, g: width % 255, b: 30 } } })
    .toFormat(format)
    .toBuffer();

beforeAll(async () => {
  files.set('aaaa-0001', { mime_type: 'image/png', bytes: await picture(101, 'png') });
  files.set('aaaa-0002', { mime_type: 'image/jpeg', bytes: await picture(102, 'jpeg') });
  files.set('bbbb-0001', { mime_type: 'application/pdf', bytes: Buffer.from('%PDF-1.4') });
  files.set('bbbb-0002', { mime_type: 'image/png', bytes: Buffer.from('not really a png') });
  files.set('bbbb-0003', { mime_type: 'image/heic', bytes: Buffer.from('ftypheic') });
  files.set('cccc-0001', {
    mime_type: 'image/svg+xml',
    bytes: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 80 20"><text x="0" y="15">VectorLogo</text></svg>'),
  });
});

// Per test, not once: the server unit lane undoes env stubs after every test.
beforeEach(() => {
  vi.stubEnv('NEXTAUTH_URL', HOST);
});

afterEach(() => {
  vi.unstubAllEnvs();
});

afterAll(async () => {
  await browserPoolService.cleanup();
});

describe('document pictures in a real PDF', () => {
  it('prints a picture from a relative and from a full address', async () => {
    const { widths, text } = await print([`${view('aaaa-0001')}?t=1`, `${HOST}${view('aaaa-0002')}`]);

    expect(widths).toEqual([101, 102]);
    expect(text).toContain('Quote body');
    expect(text).not.toContain('alt-text');
  }, 60_000);

  it('keeps a vector logo that has no fixed size', async () => {
    const { text } = await print([view('cccc-0001')]);

    expect(text).toContain('VectorLogo');
  }, 60_000);

  it('leaves out every picture it cannot embed, without its text, and logs each one', async () => {
    warn.mockClear();
    const { widths, text } = await print([
      view('aaaa-0001'),
      view('dddd-0001'), // no such file
      view('bbbb-0001'), // a datasheet, not an image
      view('bbbb-0002'), // damaged
      view('bbbb-0003'), // HEIC
      'https://127.0.0.1/logo.png', // an address the server refuses to fetch
    ]);

    expect(widths).toEqual([101]);
    expect(text.trim()).toBe('Quote body');
    const omitted = warn.mock.calls.filter(([message]) => String(message).startsWith('[isolatedRendering]'));
    expect(omitted.every(([, details]) => !String(details.src).includes('base64,'))).toBe(true);
  }, 60_000);
});
