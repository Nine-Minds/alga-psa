import JSZip from 'jszip';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import * as F from './__fixtures__/build';
import { fileSource } from './__fixtures__/sources';
import { DEFAULT_BUDGET, LIMITS, readAttachmentContent, type AttachmentSource } from './index';

const mammothCalls = vi.hoisted(() => ({ convertToHtml: 0 }));
vi.mock('mammoth', async (importOriginal) => {
  const actual: any = await importOriginal();
  const real = actual.default ?? actual;
  return {
    default: {
      ...real,
      images: real.images,
      convertToHtml: (...args: unknown[]) => {
        mammothCalls.convertToHtml += 1;
        return real.convertToHtml(...args);
      },
    },
  };
});

const DOCX = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
const read = (sources: AttachmentSource[]) => readAttachmentContent(sources, { docIndex: 0, unitIndex: 0 }, DEFAULT_BUDGET);

/** A tiny zip whose one entry inflates to `inflatedBytes` of zeros. */
async function bomb(inflatedBytes: number): Promise<Buffer> {
  const z = new JSZip();
  z.file('[Content_Types].xml', '<Types/>');
  z.file('word/document.xml', Buffer.alloc(inflatedBytes), { compression: 'DEFLATE', compressionOptions: { level: 9 } });
  return z.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE', compressionOptions: { level: 9 } });
}

function expectFallback(r: Awaited<ReturnType<typeof read>>, reason: string) {
  expect(r.blocks.some((b) => b.type === 'resource_link')).toBe(true);
  expect(r.blocks.some((b) => b.type === 'image' || (b as any).type === 'resource')).toBe(false);
  expect(r.omitted).toEqual([expect.objectContaining({ reason })]);
}

describe('DOCX decompression cap', () => {
  beforeEach(() => {
    mammothCalls.convertToHtml = 0;
  });

  it('a small zip that inflates past the cap falls back as too_large and mammoth is never called', async () => {
    const zip = await bomb(LIMITS.maxDocxInflatedBytes + 1024 * 1024);
    expect(zip.length).toBeLessThan(LIMITS.maxDocxBytes / 10);
    const r = await read([fileSource('bomb.docx', DOCX, zip)]);
    expectFallback(r, 'too_large');
    expect(mammothCalls.convertToHtml).toBe(0);
  }, 60_000);

  it('enforces the cap while inflating when the central directory under-declares the size', async () => {
    const zip = await bomb(LIMITS.maxDocxInflatedBytes + 1024 * 1024);
    // Rewrite the declared uncompressed size of every central-directory entry to 1 byte.
    let at = zip.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
    while (at >= 0) {
      zip.writeUInt32LE(1, at + 24);
      at = zip.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]), at + 4);
    }
    const r = await read([fileSource('liar.docx', DOCX, zip)]);
    expectFallback(r, 'too_large');
    expect(mammothCalls.convertToHtml).toBe(0);
  }, 60_000);

  it('a normal DOCX still converts to Markdown', async () => {
    const r = await read([fileSource('plan.docx', DOCX, await F.docx())]);
    const body = r.blocks.filter((b) => b.type === 'text').map((b) => (b as { text: string }).text).join('\n');
    expect(body).toContain('Migration plan');
    expect(r.omitted ?? []).toHaveLength(0);
    expect(mammothCalls.convertToHtml).toBe(1);
  });

  it('a malformed zip still takes the unreadable path', async () => {
    const r = await read([fileSource('broken.docx', DOCX, Buffer.from('this is not a zip file at all, just text padding'.repeat(4)))]);
    expectFallback(r, 'unreadable_docx');
    expect(mammothCalls.convertToHtml).toBe(0);
  });
});
