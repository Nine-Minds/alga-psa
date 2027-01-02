/**
 * safeFetch: server-side fetching of user-influenced URLs without SSRF.
 *
 * Policy (checked in this order, on the first URL and on every redirect hop):
 *   1. http/https only, no embedded credentials
 *   2. a literal IP host must be public
 *   3. every address returned by DNS must be public (any private answer refuses the URL)
 *   4. the connection is pinned to the validated address (no second DNS lookup)
 *   5. at most MAX_REDIRECTS redirects
 *   6. body size and total time are capped
 *   7. only allowed content types (default image/*) are returned
 */
// LEVERAGE: pattern outbound-url-policy — shared/lib/net/publicAddress.ts retains its
// stricter classification for existing shared-runtime consumers (including NAT64 and 6to4).
import dns from 'node:dns';
import { isIP, type LookupFunction } from 'node:net';
import { Agent, request as undiciRequest } from 'undici';

export class UnsafeUrlError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UnsafeUrlError';
  }
}

export class ResponseTooLargeError extends Error {
  constructor(maxBytes: number) {
    super(`Response exceeds ${maxBytes} bytes`);
    this.name = 'ResponseTooLargeError';
  }
}

const MAX_REDIRECTS = 3;
const DEFAULT_MAX_BYTES = 5 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 5000;

// ---------------------------------------------------------------------------
// Address classification
// ---------------------------------------------------------------------------

function parseIPv4(ip: string): number[] | null {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  const octets = parts.map((p) => (/^\d{1,3}$/.test(p) ? Number(p) : NaN));
  return octets.every((o) => o >= 0 && o <= 255) ? octets : null;
}

function isAllowedIPv4([a, b, c]: number[], allowLan = false): boolean {
  if (a === 0) return false; // "this network", 0.0.0.0
  if (a === 10) return allowLan; // RFC1918
  if (a === 100 && b >= 64 && b <= 127) return false; // CGNAT
  if (a === 127) return false; // loopback
  if (a === 169 && b === 254) return false; // link-local / cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return allowLan; // RFC1918
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return false; // IETF protocol assignments / TEST-NET-1
  if (a === 192 && b === 168) return allowLan; // RFC1918
  if (a === 192 && b === 88 && c === 99) return false; // deprecated relay anycast
  if (a === 198 && (b === 18 || b === 19)) return false; // benchmarking
  if (a === 198 && b === 51 && c === 100) return false; // TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return false; // TEST-NET-3
  if (a >= 224) return false; // multicast, reserved, broadcast
  return true;
}

/** Expand an IPv6 literal to 8 16-bit groups, or null if malformed. */
function parseIPv6(input: string): number[] | null {
  let ip = input;
  const zone = ip.indexOf('%');
  if (zone !== -1) ip = ip.slice(0, zone);

  // Embedded dotted IPv4 tail (e.g. ::ffff:127.0.0.1)
  const lastColon = ip.lastIndexOf(':');
  if (lastColon !== -1 && ip.slice(lastColon + 1).includes('.')) {
    const v4 = parseIPv4(ip.slice(lastColon + 1));
    if (!v4) return null;
    const hi = ((v4[0] << 8) | v4[1]).toString(16);
    const lo = ((v4[2] << 8) | v4[3]).toString(16);
    ip = `${ip.slice(0, lastColon + 1)}${hi}:${lo}`;
  }

  const halves = ip.split('::');
  if (halves.length > 2) return null;
  const toGroups = (s: string) => (s === '' ? [] : s.split(':'));
  const head = toGroups(halves[0]);
  const tail = halves.length === 2 ? toGroups(halves[1]) : [];
  let groups: string[];
  if (halves.length === 2) {
    const missing = 8 - head.length - tail.length;
    if (missing < 1) return null;
    groups = [...head, ...Array(missing).fill('0'), ...tail];
  } else {
    groups = head;
  }
  if (groups.length !== 8) return null;
  const out = groups.map((g) => (/^[0-9a-fA-F]{1,4}$/.test(g) ? parseInt(g, 16) : NaN));
  return out.every((n) => !Number.isNaN(n)) ? out : null;
}

function v4FromGroups(hi: number, lo: number): number[] {
  return [hi >> 8, hi & 0xff, lo >> 8, lo & 0xff];
}

/**
 * True only for globally routable unicast addresses. Anything unparseable is
 * treated as non-public (fail closed).
 */
export function isPublicAddress(ip: string): boolean {
  return isAllowedOutboundAddress(ip, false, true);
}

export function isAllowedOutboundAddress(ip: string, allowLan = false, allowTransition = false): boolean {
  const host = ip.startsWith('[') && ip.endsWith(']') ? ip.slice(1, -1) : ip;
  const family = isIP(host.split('%')[0]);
  if (family === 4) {
    const octets = parseIPv4(host);
    return octets ? isAllowedIPv4(octets, allowLan) : false;
  }
  if (family === 6) {
    const g = parseIPv6(host);
    if (!g) return false;

    const first96Zero = g.slice(0, 5).every((x) => x === 0);
    // ::ffff:a.b.c.d (IPv4-mapped): judge the embedded IPv4 address
    if (first96Zero && g[5] === 0xffff) return isAllowedIPv4(v4FromGroups(g[6], g[7]), allowLan);
    // ::/96 (unspecified, loopback, deprecated IPv4-compatible): never public
    if (g.slice(0, 6).every((x) => x === 0)) return false;
    // 64:ff9b::/96 (NAT64): judge the embedded IPv4 address
    if (g[0] === 0x64 && g[1] === 0xff9b && g.slice(2, 6).every((x) => x === 0)) {
      return allowTransition && isAllowedIPv4(v4FromGroups(g[6], g[7]));
    }
    // 2002::/16 (6to4): judge the embedded IPv4 address
    if (g[0] === 0x2002) return allowTransition && isAllowedIPv4(v4FromGroups(g[1], g[2]));
    // Only global unicast 2000::/3 is public; this excludes ::1, fe80::/10,
    // fc00::/7, ff00::/8 and everything else.
    if ((g[0] & 0xe000) !== 0x2000) return false;
    if (g[0] === 0x2001 && (g[1] < 0x200 || g[1] === 0x0db8)) return false; // special-use / documentation
    if (g[0] === 0x3fff && g[1] < 0x1000) return false; // documentation
    return true;
  }
  return false;
}

// ---------------------------------------------------------------------------
// URL validation
// ---------------------------------------------------------------------------

export interface ResolvedAddress {
  address: string;
  family: number;
}
export type LookupFn = (hostname: string) => Promise<ResolvedAddress[]>;

export interface SafeFetchDeps {
  lookup?: LookupFn;
}

const defaultLookup: LookupFn = async (hostname) => {
  const results = await dns.promises.lookup(hostname, { all: true, verbatim: true });
  return results.map((r) => ({ address: r.address, family: r.family }));
};

export interface OutboundPolicy extends SafeFetchDeps {
  allowHttp?: boolean;
  allowLan?: boolean;
  /** Only for explicit non-production fixtures. Independent of the HTTP allowance. */
  allowUnsafeAddresses?: boolean;
}

function literalHostname(url: URL): string {
  return url.hostname.replace(/^\[|\]$/g, '');
}

/** Check the scheme, userinfo and literal addresses before a socket can bypass DNS. */
export function parseOutboundUrl(rawUrl: string, policy: OutboundPolicy = {}): URL {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new UnsafeUrlError('Invalid endpoint URL.');
  }
  if (url.protocol !== 'https:' && !(policy.allowHttp && url.protocol === 'http:')) {
    throw new UnsafeUrlError('The endpoint must use HTTPS.');
  }
  if (url.username || url.password) {
    throw new UnsafeUrlError('Endpoint URLs must not contain credentials.');
  }
  const hostname = literalHostname(url);
  const name = hostname.replace(/\.$/, '');
  if (!policy.allowUnsafeAddresses && (
    name === 'localhost' || name.endsWith('.localhost')
    || (isIP(hostname) && !isAllowedOutboundAddress(hostname, policy.allowLan))
  )) {
    throw new UnsafeUrlError('The endpoint targets a disallowed address.');
  }
  return url;
}

async function resolveOutboundAddresses(hostname: string, policy: OutboundPolicy) {
  let answers: ResolvedAddress[];
  try {
    answers = await (policy.lookup ?? defaultLookup)(hostname);
  } catch {
    throw new UnsafeUrlError('Endpoint DNS resolution failed.');
  }
  if (!answers.length || answers.some(({ address, family }) =>
    isIP(address) !== family || (family !== 4 && family !== 6)
    || (!policy.allowUnsafeAddresses && !isAllowedOutboundAddress(address, policy.allowLan))
  )) {
    throw new UnsafeUrlError('Endpoint DNS resolved to a disallowed address.');
  }
  return answers;
}

/** Preflight DNS is advisory; the socket lookup independently resolves and pins its own answers. */
export async function validateOutboundDns(url: URL, policy: OutboundPolicy): Promise<void> {
  const hostname = literalHostname(url);
  if (!isIP(hostname)) await resolveOutboundAddresses(hostname, policy);
}

/** Node TLS, HTTP and Undici use these checked answers directly, without another lookup. */
export function guardedOutboundLookup(policy: OutboundPolicy): LookupFunction {
  return (hostname, options, callback) => {
    void resolveOutboundAddresses(hostname, policy).then((answers) => {
      const matching = options.family ? answers.filter((answer) => answer.family === options.family) : answers;
      if (!matching.length) {
        callback(new UnsafeUrlError('Endpoint DNS returned no address for the requested family.'), '', 0);
      } else if (options.all) {
        callback(null, matching);
      } else {
        callback(null, matching[0].address, matching[0].family);
      }
    }, (error: Error) => callback(error, '', 0));
  };
}

export class OutboundRedirectError extends Error {
  constructor() {
    super('The endpoint redirected the request. Configure the final endpoint URL.');
    this.name = 'OutboundRedirectError';
  }
}

export function isOutboundRedirect(status: number): boolean {
  return status >= 300 && status < 400;
}

interface OutboundFetchOptions extends OutboundPolicy {
  headers: HeadersInit;
  signal: AbortSignal;
  ca?: string;
  fetchImpl?: typeof fetch;
  redirects?: { maxHops: number; credentialHeaders?: string[] };
}

/** GET an outbound resource, consuming it before releasing its guarded dispatcher. */
export async function withOutboundResponse<T>(
  rawUrl: string,
  options: OutboundFetchOptions,
  consume: (response: Response) => Promise<T>
): Promise<T> {
  const headers = new Headers(options.headers);
  const requestedHops = options.redirects?.maxHops ?? 0;
  const maxHops = Number.isInteger(requestedHops) ? Math.min(MAX_REDIRECTS, requestedHops) : 0;
  const dispatcher = options.fetchImpl ? undefined : new Agent({
    connect: { lookup: guardedOutboundLookup(options), ca: options.ca, rejectUnauthorized: true },
  });
  const send = options.fetchImpl ?? fetch;
  try {
    let url = parseOutboundUrl(rawUrl, options);
    for (let hop = 0; ; hop += 1) {
      const init: RequestInit & { dispatcher?: Agent } = {
        method: 'GET', headers, signal: options.signal, redirect: 'manual', dispatcher,
      };
      const response = await send(url.toString(), init);
      try {
        if (!isOutboundRedirect(response.status)) return await consume(response);
        if (!options.redirects || hop >= maxHops
          || ![301, 302, 303, 307, 308].includes(response.status)) throw new OutboundRedirectError();

        const location = response.headers.get('location');
        if (!location) throw new OutboundRedirectError();
        let next: URL;
        try {
          next = parseOutboundUrl(new URL(location, url).href, options);
        } catch {
          throw new OutboundRedirectError();
        }
        if (url.protocol === 'https:' && next.protocol !== 'https:') throw new OutboundRedirectError();
        if (next.origin !== url.origin) {
          for (const name of ['x-api-key', 'authorization', 'proxy-authorization', 'cookie', ...(options.redirects.credentialHeaders ?? [])]) {
            headers.delete(name);
          }
        }
        url = next;
      } finally {
        await response.body?.cancel().catch(() => undefined);
      }
      if (dispatcher) await validateOutboundDns(url, options);
    }
  } finally {
    await dispatcher?.destroy().catch(() => undefined);
  }
}

export function assertResponseLength(contentLength: unknown, maxBytes: number): void {
  if (typeof contentLength === 'string' || typeof contentLength === 'number') {
    if (Number(contentLength) > maxBytes) throw new ResponseTooLargeError(maxBytes);
  }
}

/** Bound the decoded stream as well as the declared length, including compressed responses. */
async function readBoundedBytes(
  body: AsyncIterable<Uint8Array>,
  contentLength: unknown,
  maxBytes: number,
  cancel: () => void
): Promise<Buffer> {
  try {
    assertResponseLength(contentLength, maxBytes);
    let buffer = Buffer.alloc(0);
    let bytes = 0;
    for await (const chunk of body) {
      const nextSize = bytes + chunk.byteLength;
      if (nextSize > maxBytes) throw new ResponseTooLargeError(maxBytes);
      if (nextSize > buffer.length) {
        const capacity = Math.min(maxBytes, Math.max(nextSize, 1024, buffer.length * 2));
        const grown = Buffer.allocUnsafe(capacity);
        buffer.copy(grown, 0, 0, bytes);
        buffer = grown;
      }
      buffer.set(chunk, bytes);
      bytes = nextSize;
    }
    return buffer.subarray(0, bytes);
  } catch (error) {
    cancel();
    throw error;
  }
}

export async function readBoundedText(
  body: AsyncIterable<Uint8Array>,
  contentLength: unknown,
  maxBytes: number,
  cancel: () => void
): Promise<string> {
  return (await readBoundedBytes(body, contentLength, maxBytes, cancel)).toString('utf8');
}

export async function readBoundedFetchText(response: Response, maxBytes: number): Promise<string> {
  const body = response.body;
  if (!body) {
    assertResponseLength(response.headers.get('content-length'), maxBytes);
    return '';
  }
  const reader = body.getReader();
  async function* chunks() {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return;
      yield value;
    }
  }
  try {
    return await readBoundedText(chunks(), response.headers.get('content-length'), maxBytes, () => {
      void reader.cancel().catch(() => undefined);
    });
  } finally {
    reader.releaseLock();
  }
}

/**
 * Validate a URL against the policy and return the address the connection must use.
 * Throws UnsafeUrlError on any violation.
 */
export async function assertPublicUrl(
  rawUrl: string,
  deps: SafeFetchDeps = {}
): Promise<{ url: URL; address: string; family: number }> {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new UnsafeUrlError('Invalid URL');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new UnsafeUrlError(`Unsupported protocol: ${url.protocol}`);
  }
  if (url.username || url.password) {
    throw new UnsafeUrlError('URLs with embedded credentials are not allowed');
  }

  const hostname = url.hostname.startsWith('[') ? url.hostname.slice(1, -1) : url.hostname;
  if (!hostname) throw new UnsafeUrlError('URL has no host');

  const literalFamily = isIP(hostname);
  if (literalFamily) {
    if (!isPublicAddress(hostname)) {
      throw new UnsafeUrlError('Address is not publicly routable');
    }
    return { url, address: hostname, family: literalFamily };
  }

  const lookup = deps.lookup ?? defaultLookup;
  let answers: ResolvedAddress[];
  try {
    answers = await lookup(hostname);
  } catch (error) {
    throw new UnsafeUrlError(`DNS resolution failed: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!answers || answers.length === 0) {
    throw new UnsafeUrlError('DNS returned no addresses');
  }
  if (answers.some((a) => !isPublicAddress(a.address))) {
    throw new UnsafeUrlError('Host resolves to a non-public address');
  }
  return { url, address: answers[0].address, family: answers[0].family || isIP(answers[0].address) };
}

// ---------------------------------------------------------------------------
// Fetch
// ---------------------------------------------------------------------------

export interface SafeRequestInit {
  url: URL;
  /** Validated address the connection MUST use. */
  address: string;
  family: number;
  signal: AbortSignal;
  method?: string;
  headers?: Record<string, string>;
  body?: string | Uint8Array;
}
export interface SafeResponse {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: AsyncIterable<Uint8Array>;
  destroy?: () => void;
}
export type SafeRequestFn = (init: SafeRequestInit) => Promise<SafeResponse>;

/** Default transport: undici with the connection pinned to the validated address. */
const defaultRequest: SafeRequestFn = async ({ url, address, family, signal, method = 'GET', headers, body: requestBody }) => {
  const dispatcher = new Agent({
    connect: {
      // Ignore the hostname: always connect to the address we validated.
      // TLS SNI / certificate checks still use the URL hostname.
      lookup: (_hostname: string, options: any, callback: any) => {
        if (options && options.all) callback(null, [{ address, family }]);
        else callback(null, address, family);
      },
    },
  });
  const res = await undiciRequest(url, {
    method,
    dispatcher,
    signal,
    headers: { accept: 'image/*', 'user-agent': 'alga-psa-safe-fetch', ...headers },
    body: requestBody,
  }).catch(async (error) => {
    await dispatcher.destroy().catch(() => undefined);
    throw error;
  });
  const closeAgent = () => {
    void dispatcher.close().catch(() => undefined);
  };
  async function* readBody() {
    try {
      for await (const chunk of res.body) yield chunk as Uint8Array;
    } finally {
      closeAgent();
    }
  }
  return {
    status: res.statusCode,
    headers: res.headers,
    body: readBody(),
    destroy: () => {
      res.body.destroy();
      closeAgent();
    },
  };
};

export interface SafeOutboundFormOptions extends SafeFetchDeps {
  /** Injected transport is primarily useful for exercising the security boundary without networking. */
  request?: SafeRequestFn;
  timeoutMs?: number;
  maxResponseBytes?: number;
}

const DEFAULT_FORM_TIMEOUT_MS = 15_000;
const DEFAULT_FORM_RESPONSE_BYTES = 1024 * 1024;

/** Validate a token endpoint as HTTPS and pin the connection to a public DNS answer. */
export async function assertPublicHttpsUrl(
  rawUrl: string,
  deps: SafeFetchDeps = {},
): Promise<{ url: URL; address: string; family: number }> {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new UnsafeUrlError('Invalid URL');
  }
  if (url.protocol !== 'https:') throw new UnsafeUrlError('HTTPS is required');
  const hostname = url.hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '').toLowerCase();
  if (hostname === 'localhost' || hostname.endsWith('.localhost')) {
    throw new UnsafeUrlError('Localhost destinations are not allowed');
  }
  return assertPublicUrl(url.toString(), deps);
}

/**
 * POST OAuth form credentials to one validated HTTPS destination. The
 * transport is pinned to the validated DNS address and deliberately does not
 * follow redirects. Error messages never contain form data or response bodies.
 */
export async function postSafeOutboundForm<T = unknown>(
  rawUrl: string,
  form: URLSearchParams,
  options: SafeOutboundFormOptions = {},
): Promise<{ status: number; data: T }> {
  const target = await assertPublicHttpsUrl(rawUrl, options);
  const request = options.request ?? defaultRequest;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? DEFAULT_FORM_TIMEOUT_MS);
  let response: SafeResponse | undefined;

  try {
    response = await request({
      ...target,
      signal: controller.signal,
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
      body: form.toString(),
    });

    if (response.status >= 300 && response.status < 400) {
      response.destroy?.();
      throw new UnsafeUrlError('Outbound token endpoint redirects are not allowed');
    }
    if (response.status < 200 || response.status >= 300) {
      response.destroy?.();
      throw new Error(`Outbound token request failed with HTTP ${response.status}`);
    }

    const maxBytes = options.maxResponseBytes ?? DEFAULT_FORM_RESPONSE_BYTES;
    let text: string;
    try {
      text = await readBoundedText(response.body, headerValue(response.headers['content-length']), maxBytes, () => response?.destroy?.());
    } catch (error) {
      if (error instanceof ResponseTooLargeError) throw new Error('Outbound token response exceeded the size limit');
      throw error;
    }
    try {
      return { status: response.status, data: JSON.parse(text) as T };
    } catch {
      throw new Error('Outbound token endpoint returned an invalid response');
    }
  } catch (error) {
    if (error instanceof UnsafeUrlError) throw error;
    if (error instanceof Error && /^Outbound token/.test(error.message)) throw error;
    throw new Error('Outbound token request failed');
  } finally {
    clearTimeout(timer);
  }
}

export interface FetchPublicBytesOptions extends SafeFetchDeps {
  maxBytes?: number;
  timeoutMs?: number;
  /** Content-type prefixes or exact types; default ['image/']. */
  allowedContentTypes?: string[];
  /** Accept header; the default transport asks for images. */
  accept?: string;
  request?: SafeRequestFn;
}

function headerValue(v: string | string[] | undefined): string {
  return Array.isArray(v) ? v[0] ?? '' : v ?? '';
}

export async function fetchPublicBytes(
  rawUrl: string,
  opts: FetchPublicBytesOptions = {}
): Promise<{ bytes: Buffer; contentType: string; finalUrl: string }> {
  const maxBytes = opts.maxBytes ?? DEFAULT_MAX_BYTES;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const allowed = (opts.allowedContentTypes ?? ['image/']).map((t) => t.toLowerCase());
  const request = opts.request ?? defaultRequest;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    let current = rawUrl;
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      // Full policy on every hop, before connecting.
      const { url, address, family } = await assertPublicUrl(current, { lookup: opts.lookup });
      const res = await request({
        url, address, family, signal: controller.signal,
        ...(opts.accept && { headers: { accept: opts.accept } }),
      });

      if ([301, 302, 303, 307, 308].includes(res.status)) {
        res.destroy?.();
        const location = headerValue(res.headers['location']);
        if (!location) throw new Error('Redirect without Location header');
        if (hop === MAX_REDIRECTS) throw new UnsafeUrlError('Too many redirects');
        current = new URL(location, url).toString();
        continue;
      }

      if (res.status < 200 || res.status >= 300) {
        res.destroy?.();
        throw new Error(`Unexpected response status ${res.status}`);
      }

      const contentType = headerValue(res.headers['content-type']).split(';')[0].trim().toLowerCase();
      if (!allowed.some((a) => contentType === a || (a.endsWith('/') && contentType.startsWith(a)))) {
        res.destroy?.();
        throw new UnsafeUrlError(`Content type not allowed: ${contentType || '(none)'}`);
      }

      const bytes = await readBoundedBytes(res.body, headerValue(res.headers['content-length']), maxBytes, () => res.destroy?.());
      return { bytes, contentType, finalUrl: url.toString() };
    }
    throw new UnsafeUrlError('Too many redirects');
  } finally {
    clearTimeout(timer);
  }
}
