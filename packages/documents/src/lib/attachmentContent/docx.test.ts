import JSZip from 'jszip';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { liveChildProcesses, runInChildProcess } from './producers/sandboxedProcess';
import { createDocxProducer, convertDocxInWorker, DOCX_WORKER_LIMITS } from './producers/docx';
import { ProducerUnreadable } from './types';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import * as F from './__fixtures__/build';
import { fileSource } from './__fixtures__/sources';
import { assertZipInflatedWithin } from './producers/zipInflatedSize';
import { DEFAULT_BUDGET, LIMITS, readAttachmentContent, type AttachmentSource } from './index';

// Every conversion goes through runInChildProcess; spy on it (pass-through) the way these tests used to spy on mammoth.
const spawns = vi.hoisted(() => ({ count: 0 }));
vi.mock('./producers/sandboxedProcess', async (importOriginal) => {
  const actual: any = await importOriginal();
  return {
    ...actual,
    runInChildProcess: (...args: unknown[]) => {
      spawns.count += 1;
      return actual.runInChildProcess(...args);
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
    spawns.count = 0;
  });

  it('a small zip that inflates past the cap falls back as too_large and mammoth is never called', async () => {
    const zip = await bomb(LIMITS.maxDocxInflatedBytes + 1024 * 1024);
    expect(zip.length).toBeLessThan(LIMITS.maxDocxBytes / 10);
    const r = await read([fileSource('bomb.docx', DOCX, zip)]);
    expectFallback(r, 'too_large');
    expect(spawns.count).toBe(0);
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
    expect(spawns.count).toBe(0);
  }, 60_000);

  it('a normal DOCX still converts to Markdown', async () => {
    const r = await read([fileSource('plan.docx', DOCX, await F.docx())]);
    const body = r.blocks.filter((b) => b.type === 'text').map((b) => (b as { text: string }).text).join('\n');
    expect(body).toContain('Migration plan');
    expect(r.omitted ?? []).toHaveLength(0);
    expect(spawns.count).toBe(1); // one worker spawned
  });

  it('a malformed zip still takes the unreadable path', async () => {
    const r = await read([fileSource('broken.docx', DOCX, Buffer.from('this is not a zip file at all, just text padding'.repeat(4)))]);
    expectFallback(r, 'unreadable_docx');
    expect(spawns.count).toBe(0);
  });
});

/** Raw bytes of a DOCX-shaped zip with the given entries (stored or deflated). */
async function zipOf(entries: Record<string, Buffer | string>): Promise<Buffer> {
  const z = new JSZip();
  for (const [name, data] of Object.entries(entries)) z.file(name, data);
  return z.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE', compressionOptions: { level: 9 } });
}

const editEocdCount = (zip: Buffer, count: number) => {
  const at = zip.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  zip.writeUInt16LE(count, at + 8);
  zip.writeUInt16LE(count, at + 10);
  return zip;
};

describe('DOCX central directory and XML budget', () => {
  beforeEach(() => {
    spawns.count = 0;
  });

  it('refuses a file whose end-record entry count was edited to 1, with no worker started', async () => {
    const zip = editEocdCount(await bomb(LIMITS.maxDocxInflatedBytes + 50 * 1024 * 1024), 1);
    const r = await read([fileSource('count.docx', DOCX, zip)]);
    expectFallback(r, 'unreadable_docx');
    expect(spawns.count).toBe(0);
  }, 60_000);

  it('refuses a file whose end-record entry count was edited upward', async () => {
    const zip = editEocdCount(await F.docx(), 40);
    expectFallback(await read([fileSource('count.docx', DOCX, zip)]), 'unreadable_docx');
    expect(spawns.count).toBe(0);
  });

  it('refuses XML totalling more than the XML budget while the whole file is well under the total cap', async () => {
    const half = Buffer.alloc(LIMITS.maxDocxXmlInflatedBytes / 2 + 1024 * 1024, 0x20);
    const zip = await zipOf({ '[Content_Types].xml': '<Types/>', 'word/document.xml': half, 'word/styles.xml': half });
    expect(half.length * 2).toBeLessThan(LIMITS.maxDocxInflatedBytes);
    expect(half.length * 2).toBeGreaterThan(LIMITS.maxDocxXmlInflatedBytes);
    expectFallback(await read([fileSource('xml.docx', DOCX, zip)]), 'too_large');
    expect(spawns.count).toBe(0);
  }, 60_000);

  it('counts .rels parts against the XML budget, but not media', async () => {
    const big = Buffer.alloc(LIMITS.maxDocxXmlInflatedBytes + 1024, 0x20);
    expectFallback(await read([fileSource('rels.docx', DOCX, await zipOf({ 'word/_rels/document.xml.rels': big }))]), 'too_large');
    expect(spawns.count).toBe(0);
    // Same bytes as media are only subject to the whole-file cap.
    const media = await zipOf({ '[Content_Types].xml': '<Types/>', 'word/media/image1.bin': big });
    await expect(assertZipInflatedWithin(media, LIMITS.maxDocxInflatedBytes, LIMITS.maxDocxXmlInflatedBytes)).resolves.toBeUndefined();
  });

  it('enforces the XML budget on produced bytes when the header under-declares', async () => {
    const zip = await zipOf({ 'word/document.xml': Buffer.alloc(LIMITS.maxDocxXmlInflatedBytes + 1024 * 1024, 0x20) });
    let at = zip.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
    zip.writeUInt32LE(1, at + 24);
    expectFallback(await read([fileSource('liar.docx', DOCX, zip)]), 'too_large');
    expect(spawns.count).toBe(0);
  });
});

describe('DOCX conversion worker', () => {
  beforeEach(() => {
    spawns.count = 0;
  });

  it('a ~9 MB word/document.xml of <w:p/> converts within the limits or falls back, and the parent stays responsive', async () => {
    const unit = '<w:p/>';
    const body = unit.repeat(Math.floor((9 * 1024 * 1024) / unit.length));
    const xml =
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>' +
      body +
      '</w:body></w:document>';
    const base = await JSZip.loadAsync(await F.docx());
    base.file('word/document.xml', xml);
    const zip = await base.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });

    let last = performance.now();
    let maxGap = 0;
    const probe = setInterval(() => {
      const now = performance.now();
      maxGap = Math.max(maxGap, now - last);
      last = now;
    }, 20);
    let r: Awaited<ReturnType<typeof read>>;
    try {
      r = await read([fileSource('wide.docx', DOCX, zip)]);
    } finally {
      clearInterval(probe);
    }
    expect(spawns.count).toBe(1);
    const converted = r.blocks.some((b) => b.type === 'text');
    if (!converted) {
      expect(r.omitted).toEqual([expect.objectContaining({ reason: expect.stringMatching(/^(too_large|unreadable_docx)$/) })]);
    }
    expect(maxGap).toBeLessThan(250);
  }, 60_000);

  it('terminates the worker and reports too_large when the deadline passes', async () => {
    const started = Date.now();
    const error = await convertDocxInWorker(await F.docx(), { ...DOCX_WORKER_LIMITS, timeoutMs: 1 }).catch((e) => e);
    expect(error).toBeInstanceOf(ProducerUnreadable);
    expect(error.reason).toBe('too_large');
    expect(Date.now() - started).toBeLessThan(5_000);
    // The parent is alive and the next conversion works.
    await expect(convertDocxInWorker(await F.docx())).resolves.toEqual(expect.objectContaining({ markdown: expect.stringContaining('Migration plan') }));
  });

  it('reports too_large when the worker hits its heap limit, through the producer fallback path', async () => {
    const producer = createDocxProducer({ ...DOCX_WORKER_LIMITS, maxOldGenerationMb: 4, maxSemiSpaceMb: 1 });
    const error = await producer
      .units({} as any, await F.docx(), { tag: 'x', effectiveMime: DOCX } as any)
      .catch((e) => e);
    expect(error).toBeInstanceOf(ProducerUnreadable);
    expect(['too_large', 'unreadable_docx']).toContain(error.reason);
  });

  it('SIGKILLs a child that never answers and reports too_large', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'alga-child-'));
    const pidFile = path.join(dir, 'pid');
    const script = path.join(dir, 'spin.cjs');
    writeFileSync(script, `require('node:fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); process.once('message', () => { for (;;) {} });`);
    try {
      const error = await runInChildProcess(script, {}, { maxOldGenerationMb: 64, maxSemiSpaceMb: 1, timeoutMs: 300, maxConcurrent: 1, queueWaitMs: 1000 }, () => null, 'unreadable_docx').catch((e) => e);
      expect(error).toBeInstanceOf(ProducerUnreadable);
      expect(error.reason).toBe('too_large');
      const pid = Number(readFileSync(pidFile, 'utf8'));
      await new Promise((r) => setTimeout(r, 200));
      expect(() => process.kill(pid, 0)).toThrow(); // gone
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  describe('concurrency limit', () => {
    const tiny = { maxOldGenerationMb: 64, maxSemiSpaceMb: 1, timeoutMs: 5000, maxConcurrent: 1, queueWaitMs: 5000 };
    const script = (body: string) => {
      const dir = mkdtempSync(path.join(tmpdir(), 'alga-child-'));
      const file = path.join(dir, 'c.cjs');
      writeFileSync(file, body);
      return { file, done: () => rmSync(dir, { recursive: true, force: true }) };
    };
    const span = (m: unknown) => (m && typeof m === 'object' && 'start' in m ? (m as { start: number; end: number }) : null);

    it('never has more than one live child with the limit at 1, and serves callers in order', async () => {
      const s = script(`const start = Date.now(); process.once('message', () => setTimeout(() => process.send({ start, end: Date.now() }), 300));`);
      let maxLive = 0;
      const probe = setInterval(() => { maxLive = Math.max(maxLive, liveChildProcesses()); }, 5);
      try {
        const spans = await Promise.all([1, 2, 3].map(() => runInChildProcess(s.file, {}, tiny, span, 'unreadable_docx'))) as Array<{ start: number; end: number }>;
        expect(maxLive).toBe(1);
        const sorted = [...spans].sort((a, b) => a.start - b.start);
        for (let i = 1; i < sorted.length; i++) expect(sorted[i].start).toBeGreaterThanOrEqual(sorted[i - 1].end - 5); // no overlap
        expect(liveChildProcesses()).toBe(0);
      } finally {
        clearInterval(probe);
        s.done();
      }
    });

    it('a queued caller whose wait runs out falls back as too_large without forking', async () => {
      const forks = path.join(tmpdir(), `alga-forks-${process.pid}-${Date.now()}`);
      const s = script(`require('node:fs').appendFileSync(${JSON.stringify(forks)}, 'x'); process.once('message', () => setTimeout(() => process.send({ start: 0, end: 0 }), 600));`);
      try {
        const first = runInChildProcess(s.file, {}, tiny, span, 'unreadable_docx');
        const error = await runInChildProcess(s.file, {}, { ...tiny, queueWaitMs: 100 }, span, 'unreadable_docx').catch((e) => e);
        expect(error).toBeInstanceOf(ProducerUnreadable);
        expect(error.reason).toBe('too_large');
        expect(liveChildProcesses()).toBe(1); // only the first child ever existed
        await first;
        expect(liveChildProcesses()).toBe(0);
        expect(readFileSync(forks, 'utf8')).toBe('x'); // the expired caller never forked
      } finally {
        rmSync(forks, { force: true });
        s.done();
      }
    });

    it('releases the slot when a child is killed for timeout, so the next call runs', async () => {
      const spin = script(`process.once('message', () => { for (;;) {} });`);
      const ok = script(`process.once('message', () => process.send({ start: 1, end: 2 }));`);
      try {
        const [timedOut, next] = await Promise.all([
          runInChildProcess(spin.file, {}, { ...tiny, timeoutMs: 200 }, span, 'unreadable_docx').catch((e) => e),
          runInChildProcess(ok.file, {}, tiny, span, 'unreadable_docx'),
        ]);
        expect(timedOut.reason).toBe('too_large');
        expect(next).toEqual({ start: 1, end: 2 });
        expect(liveChildProcesses()).toBe(0);
      } finally {
        spin.done();
        ok.done();
      }
    });
  });

  it('a malformed child message is unreadable_docx', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'alga-child-'));
    const script = path.join(dir, 'junk.cjs');
    writeFileSync(script, `process.once('message', () => process.send({ nonsense: true }));`);
    try {
      const error = await runInChildProcess(script, {}, DOCX_WORKER_LIMITS, () => null, 'unreadable_docx').catch((e) => e);
      expect(error.reason).toBe('unreadable_docx');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('a conversion error in the worker is unreadable_docx', async () => {
    const error = await convertDocxInWorker(Buffer.from('not a zip')).catch((e) => e);
    expect(error).toBeInstanceOf(ProducerUnreadable);
    expect(error.reason).toBe('unreadable_docx');
  });
});
