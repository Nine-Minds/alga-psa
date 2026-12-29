import { describe, expect, it, vi } from 'vitest';
import { JSDOM } from 'jsdom';
import type { HTTPRequest, Page } from 'puppeteer';
import logger from '../logger';
import { configureIsolatedPage, prepareHtmlForIsolatedRendering, type RenderAssetFetch } from './isolatedRendering';

describe('shared isolated rendering policy', () => {
  it('inlines validated images while removing active content and preserving document text', async () => {
    const bytes = Buffer.from('89504e470d0a1a0a', 'hex');
    const fetchAsset = vi.fn().mockResolvedValue({ bytes, contentType: 'image/png' });
    const html = await prepareHtmlForIsolatedRendering(`
      <p>Invoice total: 42</p>
      <img src="https://assets.example/logo.png" onerror="alert(1)">
      <iframe src="http://127.0.0.1/private"></iframe>
      <script>fetch('http://127.0.0.1/private')</script>
      <style>@import 'https://assets.example/style.css'; .title { color: red }</style>
    `, { fetchAsset });
    const { document } = new JSDOM(html).window;

    expect(fetchAsset).toHaveBeenCalledExactlyOnceWith('https://assets.example/logo.png', expect.objectContaining({ signal: expect.any(AbortSignal) }));
    expect(document.querySelector('img')?.getAttribute('src')).toBe(`data:image/png;base64,${bytes.toString('base64')}`);
    expect(document.querySelector('img')?.hasAttribute('onerror')).toBe(false);
    expect(document.querySelector('script, iframe')).toBeNull();
    expect(document.querySelector('p')?.textContent).toBe('Invoice total: 42');
    expect(document.querySelector('style')?.textContent).toContain('color: red');
    expect(document.querySelector('style')?.textContent).not.toContain('@import');
  });

  it('continues after a per-asset timeout that is shorter than the shared deadline', async () => {
    vi.useFakeTimers();
    try {
      const onAssetTimeout = vi.fn();
      const bytes = Buffer.from('89504e470d0a1a0a', 'hex');
      const fetchAsset = vi.fn<RenderAssetFetch>()
        .mockImplementationOnce(() => new Promise(() => {}))
        .mockResolvedValueOnce({ bytes, contentType: 'image/png' });
      const pending = prepareHtmlForIsolatedRendering(
        '<img src="https://assets.example/slow" alt="Slow"><img src="https://assets.example/fast">',
        { fetchAsset, onAssetTimeout, limits: { totalTimeoutMs: 70, perAssetTimeoutMs: 20 } },
      );
      await vi.advanceTimersByTimeAsync(0);
      expect(fetchAsset).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(20);
      const { document } = new JSDOM(await pending).window;
      expect(document.querySelector('[role="img"]')?.getAttribute('aria-label')).toBe('Slow');
      expect(document.querySelector('img')?.getAttribute('src')).toBe(`data:image/png;base64,${bytes.toString('base64')}`);
      expect(fetchAsset).toHaveBeenCalledTimes(2);
      expect(onAssetTimeout).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('blocks remote images without calling the asset fetcher', async () => {
    const fetchAsset = vi.fn();
    const html = await prepareHtmlForIsolatedRendering(
      '<img src="https://assets.example/logo.png" alt="Company logo">',
      { remoteAssets: 'block', fetchAsset }
    );
    const { document } = new JSDOM(html).window;

    expect(fetchAsset).not.toHaveBeenCalled();
    expect(document.querySelector('img')).toBeNull();
    expect(document.querySelector('[role="img"]')?.getAttribute('aria-label')).toBe('Company logo');
  });

  it("with unembeddableImages: 'omit', leaves the image out without its text and logs why", async () => {
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined as never);
    const fetchAsset = vi.fn(async (url: string) => {
      if (url.includes('page')) return { bytes: Buffer.from('<html>'), contentType: 'text/html' };
      if (url.endsWith('ok.png')) return { bytes: Buffer.from('89504e470d0a1a0a', 'hex'), contentType: 'image/png' };
      throw new Error('refused address');
    });
    const html = await prepareHtmlForIsolatedRendering(
      [
        '<p>Total 42</p>',
        '<img src="https://assets.example/ok.png" alt="Kept">',
        '<img src="https://assets.example/refused.png?token=secret" alt="Refused">',
        '<img src="https://assets.example/page" alt="Page">',
        '<img src="/api/documents/view/aaaa-1111" alt="Unresolved">',
      ].join(''),
      { fetchAsset, unembeddableImages: 'omit' }
    );
    const { document } = new JSDOM(html).window;

    expect([...document.querySelectorAll('img')].map((image) => image.getAttribute('alt'))).toEqual(['Kept']);
    expect(document.querySelector('[role="img"]')).toBeNull();
    expect(document.body.textContent?.trim()).toBe('Total 42');
    expect(warn.mock.calls.map(([, details]) => details)).toEqual([
      { src: 'https://assets.example/refused.png', reason: 'image could not be fetched' },
      { src: 'https://assets.example/page', reason: 'unsupported image source' },
      { src: '/api/documents/view/aaaa-1111', reason: 'image could not be fetched' },
    ]);
    warn.mockRestore();
  });

  it.each(['http://127.0.0.1/private', 'https://assets.example/logo.png', 'file:///etc/passwd'])
    ('aborts browser requests to %s before page content is loaded', async (url) => {
      let onRequest: (request: HTTPRequest) => void = () => { throw new Error('Request policy was not installed'); };
      const page = {
        setJavaScriptEnabled: vi.fn().mockResolvedValue(undefined),
        setRequestInterception: vi.fn().mockResolvedValue(undefined),
        on: vi.fn((_event, listener) => { onRequest = listener; }),
      };
      await configureIsolatedPage(page as unknown as Page);
      const request = { url: () => url, resourceType: () => 'image', abort: vi.fn(), continue: vi.fn() };
      onRequest(request as unknown as HTTPRequest);

      expect(page.setJavaScriptEnabled).toHaveBeenCalledWith(false);
      expect(page.setRequestInterception).toHaveBeenCalledWith(true);
      expect(request.abort).toHaveBeenCalledExactlyOnceWith('blockedbyclient');
      expect(request.continue).not.toHaveBeenCalled();
    });

  it('allows an embedded image through browser request interception', async () => {
    let onRequest: (request: HTTPRequest) => void = () => { throw new Error('Request policy was not installed'); };
    const page = {
      setJavaScriptEnabled: vi.fn().mockResolvedValue(undefined),
      setRequestInterception: vi.fn().mockResolvedValue(undefined),
      on: vi.fn((_event, listener) => { onRequest = listener; }),
    };
    await configureIsolatedPage(page as unknown as Page);
    const request = { url: () => 'data:image/png;base64,iVBORw0KGgo=', resourceType: () => 'image', abort: vi.fn(), continue: vi.fn() };
    onRequest(request as unknown as HTTPRequest);

    expect(request.continue).toHaveBeenCalledOnce();
    expect(request.abort).not.toHaveBeenCalled();
  });
});
