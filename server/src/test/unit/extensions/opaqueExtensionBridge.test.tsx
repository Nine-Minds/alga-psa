// @vitest-environment jsdom
import { render, screen } from '@testing-library/react';
import { act } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import DockerExtensionIframe from '../../../../../packages/product-extensions/ee/DockerExtensionIframe';
import { bootstrapIframe } from '../../../../../ee/server/src/lib/extensions/ui/iframeBridge';

vi.mock('@ee/lib/extensions/ui/iframeBridge', async () =>
  import('../../../../../ee/server/src/lib/extensions/ui/iframeBridge'));
vi.mock('@alga-psa/ui/components/LoadingIndicator', () => ({ default: () => null }));
vi.mock('@alga-psa/ui/lib/i18n/client', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));

afterEach(() => vi.unstubAllGlobals());

describe('opaque extension frame', () => {
  it('accepts readiness only from the sandboxed frame window', () => {
    const { container } = render(<DockerExtensionIframe src="/runner/ext-ui/test/hash/index.html" extensionId="extension" />);
    const frame = container.querySelector('iframe')!;
    expect(frame.getAttribute('sandbox')).not.toContain('allow-same-origin');
    const data = { alga: true, version: '1', type: 'ready' };
    act(() => window.dispatchEvent(new MessageEvent('message', { source: window, origin: 'null', data })));
    expect(screen.getByRole('status')).toBeTruthy();
    act(() => window.dispatchEvent(new MessageEvent('message', { source: frame.contentWindow, origin: window.location.origin, data })));
    expect(screen.getByRole('status')).toBeTruthy();
    act(() => window.dispatchEvent(new MessageEvent('message', { source: frame.contentWindow, origin: 'null', data })));
    expect(screen.queryByRole('status')).toBeNull();
  });

  it('returns API responses only on the port transferred by the verified document', async () => {
    const fetch = vi.fn(async () => new Response('ok'));
    vi.stubGlobal('fetch', fetch);
    vi.stubGlobal('FileReader', class {
      result = 'data:text/plain;base64,b2s=';
      onload?: () => void;
      readAsDataURL() { this.onload?.(); }
    });
    const frame = document.createElement('iframe');
    document.body.append(frame);
    const cleanup = bootstrapIframe({ iframe: frame, extensionId: 'test-extension' });
    const port = { postMessage: vi.fn(), close: vi.fn() } as unknown as MessagePort;
    try {
      expect(frame.getAttribute('sandbox')).toEqual('allow-scripts');
      const data = { alga: true, version: '1', type: 'apiproxy', request_id: 'request', payload: { route: '/items', method: 'GET' } };
      window.dispatchEvent(new MessageEvent('message', { source: window, origin: 'null', data, ports: [port] }));
      expect(fetch).not.toHaveBeenCalled();
      window.dispatchEvent(new MessageEvent('message', { source: frame.contentWindow, origin: 'null', data, ports: [port] }));
      await vi.waitFor(() => expect(port.postMessage).toHaveBeenCalledWith(expect.objectContaining({ payload: { body: 'b2s=' } })));
      expect(fetch).toHaveBeenCalledWith(expect.objectContaining({ pathname: '/api/ext-proxy/test-extension/items' }), expect.anything());
    } finally {
      cleanup();
      frame.remove();
    }
  });
});

it('rejects the app host and its cookie-sharing siblings as configured extension origins', async () => {
  const { isIsolatedExtensionHost } = await import('../../../../../packages/product-extensions/ee/lib/extensions/assets/isolatedHost');
  expect(isIsolatedExtensionHost('app.example.co.uk', 'app.example.co.uk')).toBe(false);
  expect(isIsolatedExtensionHost('extension.example.co.uk', 'app.example.co.uk')).toBe(false);
  expect(isIsolatedExtensionHost('extension.example.net', 'app.example.co.uk')).toBe(true);
});
