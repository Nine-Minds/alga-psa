import http from 'node:http';
import { Readable } from 'node:stream';
import { readBoundedRenderAsset, type RenderAssetFetch } from '@alga-psa/core/rendering/isolatedRendering';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { fetchPublicBytes, type LookupFn } from '@alga-psa/core/net/safeFetch';
import { renderHtmlToPng, resolveRemoteAssets } from './renderHtmlToPng';

const PNG_MAGIC = Buffer.from('89504e470d0a1a0a', 'hex');
const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=',
  'base64'
);
const FAILURE_SVG = Buffer.from(
  '<svg width="400" height="300"><rect width="100%" height="100%" fill="#e5e7eb"/><text x="20" y="150" fill="#4b5563" font-size="16">Preview unavailable</text></svg>'
);

let server: http.Server;
let port = 0;
let connections = 0;
let requests: string[] = [];
let completedRequests: string[] = [];
let responseBytes: Buffer | null = null;
let responseDelayMs = 0;
let smallResponseDelayMs = 0;
let failurePng: Buffer;

beforeAll(async () => {
  const sharpModule = await import('sharp');
  const sharp = (sharpModule as any).default ?? sharpModule;
  failurePng = await sharp(FAILURE_SVG).png().toBuffer();

  server = http.createServer((req, res) => {
    requests.push(req.url ?? '');
    const send = () => {
      completedRequests.push(req.url ?? '');
      res.writeHead(200, { 'content-type': 'image/png' });
      res.end(req.url?.startsWith('/large-repeated.png') ? responseBytes ?? TINY_PNG : TINY_PNG);
    };
    const delay = req.url?.startsWith('/large-repeated.png') ? responseDelayMs : smallResponseDelayMs;
    if (delay) setTimeout(send, delay);
    else send();
  });
  server.on('connection', () => {
    connections += 1;
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  port = (server.address() as AddressInfo).port;

  const firstContent = await renderHtmlToPng({ kind: 'text', text: 'renderer success probe alpha' });
  const secondContent = await renderHtmlToPng({ kind: 'text', text: 'renderer success probe beta' });
  expect(firstContent.subarray(0, 8).equals(PNG_MAGIC)).toBe(true);
  expect(secondContent.subarray(0, 8).equals(PNG_MAGIC)).toBe(true);
  expect(firstContent.equals(failurePng)).toBe(false);
  expect(secondContent.equals(failurePng)).toBe(false);
  expect(firstContent.equals(secondContent)).toBe(false);
}, 60000);

afterAll(async () => {
  await new Promise<void>((r) => server.close(() => r()));
});

function loopbackHtml(): string {
  const base = `http://127.0.0.1:${port}`;
  return `
    <style>@import url("${base}/import.css"); .bg { background: url(${base}/y) }</style>
    <link rel="stylesheet" href="${base}/link.css">
    <p class="bg">hello</p>
    <img src="${base}/x.png" alt="internal">
    <img srcset="${base}/s.png 1x" alt="srcset">
    <iframe src="${base}/frame"></iframe>
    <video poster="${base}/poster.png"></video>
    <object data="${base}/obj"></object>
    <script>fetch("${base}/script")</script>
  `;
}

describe('renderHtmlToPng network policy', () => {
  it('1. never opens a connection to a loopback listener and still returns a PNG', async () => {
    connections = 0;
    requests = [];
    const png = await renderHtmlToPng({ kind: 'rich-html', html: loopbackHtml() });
    expect(png.subarray(0, 8).equals(PNG_MAGIC)).toBe(true);
    expect(png.equals(failurePng)).toBe(false);
    // Let any straggling request land before asserting.
    await new Promise((r) => setTimeout(r, 300));
    expect(requests).toEqual([]);
    expect(connections).toBe(0);
  }, 60000);

  it('1b. block mode: iframe/object/link/import/script/poster to loopback open no socket', async () => {
    connections = 0;
    requests = [];
    const png = await renderHtmlToPng({ kind: 'rich-html', html: loopbackHtml() }, { remoteAssets: 'block' });
    expect(png.subarray(0, 8).equals(PNG_MAGIC)).toBe(true);
    expect(png.equals(failurePng)).toBe(false);
    await new Promise((r) => setTimeout(r, 300));
    expect(connections).toBe(0);
  }, 60000);

  it('2. remoteAssets "block" renders with a placeholder and no network', async () => {
    connections = 0;
    const html = `<img src="http://127.0.0.1:${port}/x.png" alt="pic">`;
    const rewritten = await resolveRemoteAssets(html, { remoteAssets: 'block' });
    expect(rewritten).not.toContain('127.0.0.1');
    expect(rewritten).toContain('pic');
    const png = await renderHtmlToPng({ kind: 'rich-html', html }, { remoteAssets: 'block' });
    expect(png.subarray(0, 8).equals(PNG_MAGIC)).toBe(true);
    expect(png.equals(failurePng)).toBe(false);
    expect(connections).toBe(0);
  }, 60000);

  it('3. inline mode embeds fetched images as data URIs and placeholders refused ones', async () => {
    const fetched: string[] = [];
    const fetchAsset = async (url: string) => {
      fetched.push(url);
      if (url.includes('bad')) throw new Error('refused');
      if (url.includes('html')) return { bytes: Buffer.from('<html>'), contentType: 'text/html' };
      return { bytes: TINY_PNG, contentType: 'image/png' };
    };
    const html =
      `<img src="https://cdn.example.com/a.png?x=1&amp;y=2" alt="ok">` +
      `<img src="https://cdn.example.com/bad.png" alt="Blocked one">` +
      `<img src="https://cdn.example.com/html">` +
      `<img src="data:image/png;base64,AAAA">` +
      `<div style="background:url('https://cdn.example.com/bg.png')"></div>` +
      `<div style="background:url(https://cdn.example.com/bad-bg.png)"></div>`;
    const out = await resolveRemoteAssets(html, { fetchAsset });

    expect(out).toContain(`src="data:image/png;base64,${TINY_PNG.toString('base64')}"`);
    expect(fetched).toContain('https://cdn.example.com/a.png?x=1&y=2');
    expect(out).not.toContain('cdn.example.com');
    expect(out).toContain('Blocked one'); // alt text preserved in placeholder
    expect(out).not.toContain('src="data:image/png;base64,AAAA"');
    // Inlined and refused style-attribute URLs both quote with &quot; so the attribute stays intact.
    expect(out.match(/url\(&quot;data:image\/png;base64,/g)).toHaveLength(2);
    expect(out).not.toContain('url("');
  });

  it('quotes url() for its HTML context, keeping style attributes intact', async () => {
    const fetchAsset = async (url: string) => {
      if (url.includes('refused')) throw new Error('refused');
      return { bytes: TINY_PNG, contentType: 'image/png' };
    };
    const out = await resolveRemoteAssets(
      '<div style="background:url(https://cdn.example.com/ok.png); color: red">a</div>' +
        '<div style="background:url(https://cdn.example.com/refused.png); color: blue">b</div>' +
        '<style>.x { background: url(https://cdn.example.com/ok.png) }</style>' +
        '<p>note:url(literal) stays as written</p>',
      { fetchAsset }
    );
    const { JSDOM } = await import('jsdom');
    const document = new JSDOM(`<body>${out}</body>`).window.document;
    const [inlined, refused] = Array.from(document.querySelectorAll('div'));
    expect(inlined.getAttribute('style')).toContain(`data:image/png;base64,${TINY_PNG.toString('base64')}`);
    expect(inlined.style.color).toBe('red');
    expect(refused.style.color).toBe('blue');
    expect(document.querySelector('style')!.textContent).toContain(`data:image/png;base64,${TINY_PNG.toString('base64')}`);
    expect(out).toContain('<p>note:url(literal) stays as written</p>');
  });

  it('inlines a large letter-only data URI in linear time without rewriting the output', async () => {
    // base64 of repeated 'i' bytes is one unbroken run of letters ("aWlp..."), the input shape
    // that makes a whole-output /[a-z-]+:url\(/ pass backtrack quadratically.
    const bytes = Buffer.alloc(3 * 1024 * 1024, 'i');
    const html = Array.from({ length: 4 }, (_, i) =>
      `<div style="background:url(https://cdn.example.com/big-${i}.png)">x</div>`
    ).join('');
    const started = Date.now();
    const out = await resolveRemoteAssets(html, {
      limits: { maxTotalBytes: 64 * 1024 * 1024, maxExpandedOutputBytes: 64 * 1024 * 1024, totalTimeoutMs: 20000 },
      fetchAsset: async () => ({ bytes, contentType: 'image/png' }),
    });
    expect(Date.now() - started).toBeLessThan(20000);
    expect(out.match(/data:image\/png;base64,aWlp/g)).toHaveLength(4);
  }, 25000);

  it('3b. default inline path goes through safeFetch and refuses loopback', async () => {
    connections = 0;
    const out = await resolveRemoteAssets(`<img src="http://127.0.0.1:${port}/x.png" alt="loop">`);
    expect(out).not.toContain('<img');
    expect(out).toContain('loop');
    expect(connections).toBe(0);
  });

  it('caps distinct sources, reuses downloads and limits the expanded output', async () => {
    const fetchAsset = vi.fn(async () => ({ bytes: TINY_PNG, contentType: 'image/png' }));
    const src = (index: number) => `<img src="https://assets.example/${index}.png" alt="img ${index}">`;
    const result = await resolveRemoteAssets(
      src(0).repeat(12) + Array.from({ length: 200 }, (_, index) => src(index + 1)).join(''),
      { fetchAsset, limits: { maxAssets: 3, maxExpandedOutputBytes: 512 } },
    );
    const document = new (await import('jsdom')).JSDOM(result).window.document;
    const images = Array.from(document.querySelectorAll('img'));
    expect(images.length).toBeGreaterThan(0);
    expect(images.reduce((bytes, image) => bytes + image.src.length, 0)).toBeLessThanOrEqual(512);
    expect(fetchAsset).toHaveBeenCalledTimes(1);
    expect(document.querySelectorAll('[role="img"]').length).toBeGreaterThan(200);
  });

  it('uses the aggregate download budget when admitting requests', async () => {
    const fetchAsset = vi.fn(async () => ({ bytes: TINY_PNG, contentType: 'image/png' }));
    const out = await resolveRemoteAssets(
      '<img src="https://assets.example/a"><img src="https://assets.example/b" alt="second">',
      { fetchAsset, limits: { maxTotalBytes: TINY_PNG.length } },
    );
    expect(fetchAsset).toHaveBeenCalledWith('https://assets.example/a', expect.objectContaining({ maxBytes: TINY_PNG.length }));
    expect(fetchAsset).toHaveBeenCalledTimes(1);
    expect(out).toContain('aria-label="second"');
  });

  it('aborts a cooperative fetch before returning the PNG fallback', async () => {
    const abort = vi.fn();
    const fetchAsset = vi.fn(async (_url: string, { signal }: { signal: AbortSignal }) => {
      await new Promise<void>((resolve) => signal.addEventListener('abort', () => {
        abort();
        resolve();
      }, { once: true }));
      return null;
    });
    const result = await renderHtmlToPng({
      kind: 'rich-html',
      html: '<img src="https://assets.example/a" /><img src="https://assets.example/b" />',
    }, { fetchAsset, limits: { totalTimeoutMs: 40 } });
    expect(result.equals(failurePng)).toBe(true);
    expect(abort).toHaveBeenCalledOnce();
    expect(fetchAsset).toHaveBeenCalledOnce();
  });

  it('lets the shared deadline own the timeout when a storage read starts between timer ticks', async () => {
    let release!: (stream: Readable) => void;
    const open = vi.fn(() => new Promise<Readable>((resolve) => { release = resolve; }));
    const fetchAsset = vi.fn<RenderAssetFetch>(async (_source, limits) => {
      const bytes = await readBoundedRenderAsset(open, limits);
      return bytes && { bytes, contentType: 'image/png' };
    });
    const onAssetTimeout = vi.fn();
    const read = vi.fn();
    const lateStream = new Readable({ read });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const now = vi.spyOn(performance, 'now').mockReturnValue(0);
    try {
      // Advance the monotonic clock fractionally after scheduling the render
      // timer, regardless of clocks read by HTML preparation before that point.
      const schedule = globalThis.setTimeout;
      const timers = vi.spyOn(globalThis, 'setTimeout').mockImplementation((callback, delay, ...args) => {
        const timer = schedule(callback, delay, ...args);
        if (delay === 70) now.mockReturnValue(0.5);
        return timer;
      });
      let pending: Promise<Buffer>;
      try {
        pending = renderHtmlToPng({
          kind: 'rich-html',
          html: '<img src="https://assets.example/first"><img src="https://assets.example/second">',
        }, { fetchAsset, limits: { totalTimeoutMs: 70 }, onAssetTimeout });
        await vi.advanceTimersByTimeAsync(0);
      } finally {
        timers.mockRestore();
      }
      expect(open).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(69);
      expect(fetchAsset).toHaveBeenCalledOnce();
      expect(onAssetTimeout).not.toHaveBeenCalled();

      now.mockReturnValue(70);
      await vi.advanceTimersByTimeAsync(1);
      expect(onAssetTimeout).toHaveBeenCalledOnce();
      expect(fetchAsset.mock.calls[0][1].signal.aborted).toBe(true);
      vi.useRealTimers();
      expect((await pending).equals(failurePng)).toBe(true);

      release(lateStream);
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(lateStream.destroyed).toBe(true);
      expect(read).not.toHaveBeenCalled();
      expect(fetchAsset).toHaveBeenCalledOnce();
    } finally {
      now.mockRestore();
      vi.useRealTimers();
      lateStream.destroy();
    }
  });

  it('returns the PNG fallback while DNS is still pending and prevents late network activity', async () => {
    let release!: (addresses: Awaited<ReturnType<LookupFn>>) => void;
    const lookup = vi.fn<LookupFn>(() => new Promise((resolve) => { release = resolve; }));
    const request = vi.fn(async () => { throw new Error('unexpected transport call'); });
    const fetchAsset = vi.fn((url, options) => fetchPublicBytes(url, { ...options, lookup, request }));
    const result = await renderHtmlToPng({
      kind: 'rich-html',
      html: '<img src="https://pending.example/a"><img src="https://next.example/b">',
    }, { fetchAsset, limits: { totalTimeoutMs: 70 } });
    expect(result.equals(failurePng)).toBe(true);
    expect(lookup).toHaveBeenCalledOnce();
    expect(lookup.mock.calls[0][1]?.aborted).toBe(true);
    release([{ address: '93.184.216.34', family: 4 }]);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(request).not.toHaveBeenCalled();
    expect(fetchAsset).toHaveBeenCalledOnce();
  }, 3000);

  it('forwards the default and overridden per-asset timeout and rejects malformed values', async () => {
    const timeoutValues: Array<number | undefined> = [];
    const fetchAsset = async (_url: string, options?: { timeoutMs: number }) => {
      timeoutValues.push(options?.timeoutMs);
      return { bytes: TINY_PNG, contentType: 'image/png' };
    };
    await resolveRemoteAssets('<img src="https://assets.example/default">', { fetchAsset });
    await resolveRemoteAssets('<img src="https://assets.example/custom">', {
      fetchAsset,
      limits: { perAssetTimeoutMs: 1200 },
    });
    expect(timeoutValues).toEqual([5000, 1200]);
    await expect(resolveRemoteAssets('<img src="https://assets.example/invalid">', {
      fetchAsset,
      limits: { perAssetTimeoutMs: 0 },
    })).rejects.toThrow(/perAssetTimeoutMs/);
  });

  it('keeps inline, blocked, and CSS assets at their original positions', async () => {
    const out = await resolveRemoteAssets(
      '<p>before</p><img src="https://assets.example/inline" alt="middle"><img src="https://assets.example/blocked" alt="after"><p style="background:url(https://assets.example/bg)">last</p>',
      { limits: { maxAssets: 1 }, fetchAsset: async () => ({ bytes: TINY_PNG, contentType: 'image/png' }) }
    );
    expect(out.indexOf('before')).toBeLessThan(out.indexOf('data:image/png'));
    expect(out.indexOf('data:image/png')).toBeLessThan(out.indexOf('after'));
    expect(out.indexOf('after')).toBeLessThan(out.indexOf('last'));
    expect(out).toContain(`url(&quot;data:image/png;base64,${'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII='}`);
  });

  it('gives image elements priority over optional CSS resources', async () => {
    const fetched: string[] = [];
    const out = await resolveRemoteAssets(
      '<p style="background:url(https://assets.example/first)">first</p><img src="https://assets.example/second" alt="second">',
      {
        limits: { maxAssets: 1 },
        fetchAsset: async (url) => {
          fetched.push(url);
          return { bytes: TINY_PNG, contentType: 'image/png' };
        },
      }
    );
    expect(fetched).toEqual(['https://assets.example/second']);
    expect(out.indexOf('data:image/png')).toBeLessThan(out.indexOf('second'));
    expect(out).toContain('url(&quot;data:image/png;base64,');
  });

  it('4. plain text/markdown-style HTML still renders to a PNG', async () => {
    const png = await renderHtmlToPng({ kind: 'rich-html', html: '<pre>just some text</pre><h1>Heading</h1><table><tr><td>x</td></tr></table>' }, {
      width: 300,
      height: 200,
    });
    expect(png.subarray(0, 8).equals(PNG_MAGIC)).toBe(true);
    expect(png.equals(failurePng)).toBe(false);
  }, 60000);

  it('resolves CSS URLs only inside parsed CSS declarations, never visible text', async () => {
    const fetchAsset = vi.fn(async () => ({ bytes: TINY_PNG, contentType: 'image/png' }));
    const out = await resolveRemoteAssets(
      '<p>report url(https://public.example/from-text).txt</p>' +
        '<div style="background-image:url(https://public.example/from-style.png)"></div>' +
        '<style>.hero { background-image: url(https://public.example/from-stylesheet.png) }</style>',
      { fetchAsset }
    );

    expect(fetchAsset).toHaveBeenCalledTimes(2);
    expect(fetchAsset).toHaveBeenCalledWith('https://public.example/from-style.png', expect.objectContaining({ timeoutMs: 5000 }));
    expect(fetchAsset).toHaveBeenCalledWith('https://public.example/from-stylesheet.png', expect.objectContaining({ timeoutMs: 5000 }));
    expect(out).toContain('report url(https://public.example/from-text).txt');
  });

  it('does not resolve URL-like content supplied as structured text', async () => {
    const fetchAsset = vi.fn(async () => ({ bytes: TINY_PNG, contentType: 'image/png' }));
    const png = await renderHtmlToPng(
      { kind: 'text', text: 'report url(https://public.example/from-text).txt' },
      { fetchAsset }
    );

    expect(png.subarray(0, 8).equals(PNG_MAGIC)).toBe(true);
    expect(png.equals(failurePng)).toBe(false);
    expect(fetchAsset).not.toHaveBeenCalled();
  }, 60000);

  it('renders uploaded filenames as text before considering embedded image URLs', async () => {
    connections = 0;
    requests = [];
    const fetchAsset = vi.fn(async () => ({ bytes: TINY_PNG, contentType: 'image/png' }));
    const png = await renderHtmlToPng(
      {
        kind: 'file-placeholder',
        fileName: `report <img src="http://127.0.0.1:${port}/from-filename"> <script>fetch("https://attacker.example/run")</script>`,
        fileType: 'Unknown File',
        fileSize: 'Unknown size',
        icon: '📄',
      },
      { fetchAsset }
    );

    expect(png.subarray(0, 8).equals(PNG_MAGIC)).toBe(true);
    expect(png.equals(failurePng)).toBe(false);
    expect(fetchAsset).not.toHaveBeenCalled();
    await new Promise((r) => setTimeout(r, 300));
    expect(requests).toEqual([]);
    expect(connections).toBe(0);
  }, 60000);
});

it.each([
  { maxAssets: 1 },
  { maxTotalBytes: TINY_PNG.length },
  { maxExpandedOutputBytes: 22 + 4 * Math.ceil(TINY_PNG.length / 3) },
])('applies renderer-wide asset limits through PNG generation (%j)', async (limits) => {
  const fetchAsset = vi.fn(async () => ({ bytes: TINY_PNG, contentType: 'image/png' }));
  const html = Array.from({ length: 140 }, (_, index) =>
    `<img src="https://assets.example/item-${index}.png" alt="Item ${index}">`).join('');
  const png = await renderHtmlToPng({ kind: 'rich-html', html }, { fetchAsset, limits });
  expect(png.subarray(0, 8).equals(PNG_MAGIC)).toBe(true);
  expect(png.equals(failurePng)).toBe(false);
  expect(fetchAsset).toHaveBeenCalledTimes(1);
}, 60_000);
