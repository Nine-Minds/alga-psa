/**
 * Minimal host-side iframe bridge for domain-forwarded extensions.
 *
 * Keeps only essentials:
 * - Optional sandbox defaulting (allow-scripts) if none provided
 * - Strict origin + source validation for incoming postMessages
 * - Resize handling with height clamping
 * - API Proxy forwarding (apiproxy -> /api/ext-proxy/...)
 */

const MIN_IFRAME_HEIGHT = 100;
const MAX_IFRAME_HEIGHT = 4000;
type ProxyMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
const ALLOWED_PROXY_METHODS = new Set<ProxyMethod>(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']);

export interface IframeBootstrapOptions {
  iframe: HTMLIFrameElement;
  extensionId?: string; // Required for API proxy
  allowedOrigin?: string; // if omitted, derived from iframe src
  minHeight?: number;
  maxHeight?: number;
}

export function bootstrapIframe(opts: IframeBootstrapOptions): () => void {
  const { iframe, extensionId, allowedOrigin, minHeight = MIN_IFRAME_HEIGHT, maxHeight = MAX_IFRAME_HEIGHT } = opts;

  if (!iframe || !(iframe instanceof HTMLIFrameElement)) {
    throw new Error('bootstrapIframe: opts.iframe must be an HTMLIFrameElement');
  }

  // Ensure sandbox attribute: default to allow-scripts only if author hasn't provided one.
  if (!iframe.hasAttribute('sandbox')) {
    iframe.setAttribute('sandbox', 'allow-scripts');
  }

  // Derive origin from src if not provided
  const iframeSrc = iframe.getAttribute('src') || '';
  const srcUrl = safeParseUrl(iframeSrc, window.location.origin);
  const opaque = !iframe.getAttribute('sandbox')?.split(/\s+/).includes('allow-same-origin');
  const acceptedOrigin = opaque ? 'null' : allowedOrigin ?? srcUrl?.origin;
  if (!acceptedOrigin || (!opaque && (acceptedOrigin === 'null' || acceptedOrigin === window.location.origin))) {
    throw new Error('Extension iframe requires an isolated origin');
  }

  const onMessage = (ev: MessageEvent) => {
    if (!iframe.contentWindow || ev.source !== iframe.contentWindow || ev.origin !== acceptedOrigin) return;
    const data = ev.data;
    if (!data || data.alga !== true || data.version !== '1') return;

    // Expect shape: { type: 'resize', payload: { height } }
    if (data.type === 'resize') {
      const raw = Number(data.payload?.height);
      if (Number.isFinite(raw)) {
        const clamped = Math.max(minHeight, Math.min(maxHeight, Math.floor(raw)));
        (iframe.style as any).height = `${clamped}px`;
      }
    }

    // Expect shape: { type: 'apiproxy', payload: { route, body? }, request_id }
    if (data.type === 'apiproxy') {
      // The transferred port stays with the sending document even if the frame navigates.
      const port = ev.ports[0];
      if (opaque && !port) return;
      const send = (message: unknown) => {
        if (port) {
          port.postMessage(message);
          port.close();
        } else {
          iframe.contentWindow?.postMessage(message, acceptedOrigin);
        }
      };
      void handleApiProxy(extensionId, data, send);
    }
  };

  window.addEventListener('message', onMessage);
  return () => window.removeEventListener('message', onMessage);
}

function safeParseUrl(href: string, base: string): URL | null {
  try {
    if (!href) return null;
    return new URL(href, base);
  } catch {
    return null;
  }
}

function resolveProxyMethod(method: unknown): ProxyMethod {
  if (typeof method !== 'string' || method.trim().length === 0) {
    // Backward compatibility for older SDK payloads.
    return 'POST';
  }
  const normalized = method.toUpperCase();
  if (ALLOWED_PROXY_METHODS.has(normalized as ProxyMethod)) {
    return normalized as ProxyMethod;
  }
  throw new Error(`Unsupported proxy method: ${method}`);
}

async function handleApiProxy(
  extensionId: string | undefined,
  data: { request_id: string; payload?: { route?: string; body?: string; method?: string } },
  send: (message: unknown) => void,
) {
  const { request_id, payload } = data;
  if (typeof request_id !== 'string' || !request_id || !extensionId) return;

  try {
    const method = resolveProxyMethod(payload?.method);
    const route = payload?.route ?? '';
    if (typeof route !== 'string' || /[\\#]|%2f|%5c|%25/i.test(route.split('?')[0])) throw new Error('Invalid proxy route');
    const prefix = `/api/ext-proxy/${encodeURIComponent(extensionId)}/`;
    const url = new URL(prefix + route.replace(/^\/+/, ''), window.location.origin);
    if (!url.pathname.startsWith(prefix)) throw new Error('Invalid proxy route');
    const body = payload?.body ? Uint8Array.from(atob(payload.body), char => char.charCodeAt(0)) : undefined;
    const response = await fetch(url, {
      method,
      headers: body && method !== 'GET' ? { 'content-type': 'application/octet-stream' } : undefined,
      body: body && method !== 'GET' ? new Blob([body]) : undefined,
      redirect: 'error',
    });
    if (!response.ok) throw new Error(`Proxy error ${response.status}`);
    const blob = await response.blob();
    const encoded = await new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result).split(',')[1] ?? '');
      reader.onerror = () => reject(new Error('Failed to read proxy response'));
      reader.readAsDataURL(blob);
    });
    send({ alga: true, version: '1', type: 'apiproxy_response', request_id, payload: { body: encoded } });
  } catch {
    send({ alga: true, version: '1', type: 'apiproxy_response', request_id, payload: { error: 'Extension API request failed' } });
  }
}
