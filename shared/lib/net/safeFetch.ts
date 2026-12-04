/**
 * safeFetch — server-side GET of a caller-supplied URL with SSRF protection.
 *
 * Policy (ee/docs/plans/2026-10-20-mcp-doc-attachments.md §4):
 *  - https only, no userinfo, default port / 443 only
 *  - every resolved address must be public (IPv4-mapped IPv6 is unwrapped first)
 *  - the connection is pinned to the vetted address (no check-then-refetch gap)
 *  - manual redirects, at most 3, each hop fully re-validated, no https -> http
 *  - 15 s to response headers, 20 s overall, hard byte cap (header + streamed)
 *  - fails closed: there is deliberately NO environment override for private ranges
 *
 * `lookup` and `fetch` are injected so tests run without a network.
 *
 * Error messages never include the URL path or query: callers hand us signed
 * (credential-bearing) URLs. Only the hostname may be mentioned.
 */
import dns from 'node:dns/promises';
import { BlockList, isIP } from 'node:net';
import { performance } from 'node:perf_hooks';
import { domainToASCII } from 'node:url';
import { Agent, fetch as undiciFetch } from 'undici';

export class UnsafeUrlError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UnsafeUrlError';
  }
}

/** Optional caller policy retained for existing tenant-scoped document fetchers. */
export class FetchHostNotAllowedError extends Error {
  readonly hostname: string;
  readonly viaRedirect: boolean;

  constructor(hostname: string, viaRedirect = false) {
    super(viaRedirect
      ? `A redirect led to ${hostname}, which is not an allowed download host`
      : `${hostname} is not an allowed download host`);
    this.name = 'FetchHostNotAllowedError';
    this.hostname = hostname;
    this.viaRedirect = viaRedirect;
  }
}

export type UrlFetchFailureReason =
  | 'status'
  | 'too_large'
  | 'timeout'
  | 'too_many_redirects'
  | 'bad_redirect'
  | 'network';

export class UrlFetchError extends Error {
  readonly reason: UrlFetchFailureReason;
  /** Status returned by the remote server. Informational only — never our own response status. */
  readonly upstreamStatus?: number;

  constructor(reason: UrlFetchFailureReason, message: string, upstreamStatus?: number) {
    super(message);
    this.name = 'UrlFetchError';
    this.reason = reason;
    this.upstreamStatus = upstreamStatus;
  }
}

export interface ResolvedAddress {
  address: string;
  family: number;
}

export interface SafeFetchDeps {
  /** Resolve every address for a hostname (`dns.lookup(host, { all: true })` shape). */
  lookup?: (hostname: string) => Promise<ResolvedAddress[]>;
  /**
   * Perform one HTTP request. `pin` is the vetted address the connection MUST use,
   * regardless of what the hostname would resolve to now. Must honour `init.signal`.
   */
  fetch?: (url: string, init: SafeFetchInit, pin: ResolvedAddress) => Promise<Response>;
}

export interface SafeFetchInit {
  method: 'GET';
  headers: Record<string, string>;
  redirect: 'manual';
  signal: AbortSignal;
}

export interface SafeFetchOptions {
  /** Maximum response body size in bytes. */
  maxBytes: number;
  /** Time allowed to reach response headers, per hop. Default 15 s. */
  connectTimeoutMs?: number;
  /** Total budget for all hops plus body streaming. Default 20 s. */
  totalTimeoutMs?: number;
  /** Maximum redirects followed. Default 3. */
  maxRedirects?: number;
  /** Additional caller restriction, checked before DNS for every redirect hop. */
  hostPolicy?: (hostname: string) => boolean;
}

export function normalizeHostForMatching(host: string): string {
  return domainToASCII(host.replace(/\.$/, '').toLowerCase());
}

export function hostMatchesPattern(hostname: string, pattern: string): boolean {
  const host = normalizeHostForMatching(hostname);
  if (!host) return false;
  if (pattern.startsWith('*.')) {
    const base = normalizeHostForMatching(pattern.slice(2));
    return base !== '' && host.length > base.length + 1 && host.endsWith(`.${base}`);
  }
  const exact = normalizeHostForMatching(pattern);
  return exact !== '' && host === exact;
}

/** Build a normalized exact/wildcard hostname policy for existing callers. */
export function createHostPolicy(patterns: readonly string[]): (hostname: string) => boolean {
  const list = [...patterns];
  return (hostname) => list.some((pattern) => hostMatchesPattern(hostname, pattern));
}

export interface SafeFetchResult {
  bytes: Buffer;
  status: number;
  headers: Headers;
}

export const SAFE_FETCH_DEFAULTS = {
  connectTimeoutMs: 15_000,
  totalTimeoutMs: 20_000,
  maxRedirects: 3,
} as const;

// ---------------------------------------------------------------------------
// Address policy
// ---------------------------------------------------------------------------

const blocked = new BlockList();
for (const [net, prefix] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
] as const) {
  blocked.addSubnet(net, prefix, 'ipv4');
}
blocked.addAddress('255.255.255.255', 'ipv4');
blocked.addAddress('::', 'ipv6');
blocked.addAddress('::1', 'ipv6');
blocked.addSubnet('fc00::', 7, 'ipv6');
blocked.addSubnet('fe80::', 10, 'ipv6');
blocked.addSubnet('ff00::', 8, 'ipv6');
blocked.addSubnet('64:ff9b::', 96, 'ipv6');
blocked.addSubnet('64:ff9b:1::', 48, 'ipv6'); // local-use IPv4/IPv6 translation
blocked.addSubnet('100::', 64, 'ipv6'); // discard-only
blocked.addSubnet('100:0:0:1::', 64, 'ipv6'); // dummy prefix
blocked.addSubnet('2001:10::', 28, 'ipv6'); // deprecated ORCHID
blocked.addSubnet('2001:db8::', 32, 'ipv6');
blocked.addSubnet('2001::', 23, 'ipv6'); // protocol assignments and special-purpose ranges
blocked.addSubnet('2002::', 16, 'ipv6'); // 6to4 embeds IPv4 destinations
blocked.addSubnet('3fff::', 20, 'ipv6'); // documentation range
blocked.addSubnet('5f00::', 16, 'ipv6'); // Segment Routing SIDs
blocked.addSubnet('fec0::', 10, 'ipv6'); // deprecated site-local unicast

/** Expand an IPv6 literal to eight 16-bit groups, or null when malformed. */
function expandIPv6(input: string): number[] | null {
  let addr = input.split('%')[0]!;
  // Trailing dotted IPv4 ("::ffff:127.0.0.1") -> two hex groups.
  const dotted = /^(.*:)(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/.exec(addr);
  if (dotted) {
    const octets = dotted[2]!.split('.').map(Number);
    if (octets.some((o) => o > 255)) return null;
    const hi = ((octets[0]! << 8) | octets[1]!).toString(16);
    const lo = ((octets[2]! << 8) | octets[3]!).toString(16);
    addr = `${dotted[1]}${hi}:${lo}`;
  }
  const halves = addr.split('::');
  if (halves.length > 2) return null;
  const parse = (part: string) => (part === '' ? [] : part.split(':'));
  const head = parse(halves[0]!);
  const tail = halves.length === 2 ? parse(halves[1]!) : [];
  const missing = 8 - head.length - tail.length;
  if (halves.length === 1 ? head.length !== 8 : missing < 1) return null;
  const groups = [...head, ...Array<string>(halves.length === 2 ? missing : 0).fill('0'), ...tail];
  const nums = groups.map((g) => (/^[0-9a-f]{1,4}$/i.test(g) ? parseInt(g, 16) : NaN));
  return nums.length === 8 && nums.every((n) => !Number.isNaN(n)) ? nums : null;
}

/** If an IPv6 address embeds an IPv4 address (mapped or compatible), return it dotted. */
function unwrapEmbeddedIPv4(groups: number[]): string | null {
  const leadingZero = groups.slice(0, 5).every((g) => g === 0);
  const mapped = leadingZero && groups[5] === 0xffff;
  const compatible = leadingZero && groups[5] === 0;
  if (!mapped && !compatible) return null;
  const hi = groups[6]!;
  const lo = groups[7]!;
  return `${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`;
}

/** True when `address` (a literal IP) is in a range this fetcher must never connect to. */
export function isBlockedAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 4) return blocked.check(address, 'ipv4');
  if (family === 6) {
    const groups = expandIPv6(address);
    if (!groups) return true; // unparseable -> fail closed
    const embedded = unwrapEmbeddedIPv4(groups);
    if (embedded) return blocked.check(embedded, 'ipv4');
    // Public IPv6 destinations must be global-unicast space (2000::/3).
    // This also rejects reserved, transition, and other non-global ranges
    // that are not individually represented in the special-purpose registry.
    if (groups[0]! < 0x2000 || groups[0]! > 0x3fff) return true;
    return blocked.check(address, 'ipv6');
  }
  return true; // not an IP at all -> fail closed
}

function normalizeHostname(hostname: string): string {
  return hostname.replace(/^\[/, '').replace(/\]$/, '').replace(/\.$/, '').toLowerCase();
}

// ---------------------------------------------------------------------------
// Default (production) dependencies
// ---------------------------------------------------------------------------

const defaultLookup: NonNullable<SafeFetchDeps['lookup']> = async (hostname) => {
  const results = await dns.lookup(hostname, { all: true, verbatim: true });
  return results.map((r) => ({ address: r.address, family: r.family }));
};

/**
 * A `net.connect` compatible lookup that always answers with the vetted address.
 * Exported so the pinning contract can be tested directly.
 */
export function createPinnedLookup(pin: ResolvedAddress) {
  return (
    _hostname: string,
    options: { all?: boolean } | undefined,
    callback: (err: Error | null, address: any, family?: number) => void,
  ): void => {
    if (options && options.all) {
      callback(null, [{ address: pin.address, family: pin.family }]);
    } else {
      callback(null, pin.address, pin.family);
    }
  };
}

const defaultFetch: NonNullable<SafeFetchDeps['fetch']> = async (url, init, pin) => {
  // A fresh Agent per hop whose connect() can only reach the vetted IP. The URL (and
  // therefore TLS SNI and certificate verification) still uses the original hostname.
  const agent = new Agent({
    connect: { lookup: createPinnedLookup(pin) as any },
    connections: 1,
    pipelining: 0,
  });
  const res = (await undiciFetch(url, {
    method: init.method,
    headers: init.headers,
    redirect: init.redirect,
    signal: init.signal,
    dispatcher: agent,
  })) as unknown as Response;
  // Release the socket when the body is finished or abandoned.
  init.signal.addEventListener('abort', () => void agent.destroy(), { once: true });
  const origBody = res.body;
  if (origBody) {
    const reader = origBody.getReader();
    const wrapped = new ReadableStream<Uint8Array>({
      async pull(controller) {
        try {
          const { done, value } = await reader.read();
          if (done) {
            controller.close();
            void agent.close();
          } else {
            controller.enqueue(value);
          }
        } catch (error) {
          controller.error(error);
          void agent.destroy();
        }
      },
      async cancel(reason) {
        await reader.cancel(reason).catch(() => undefined);
        void agent.destroy();
      },
    });
    return new Response(wrapped, { status: res.status, statusText: res.statusText, headers: res.headers });
  }
  void agent.close();
  return res;
};

// ---------------------------------------------------------------------------
// URL validation
// ---------------------------------------------------------------------------

function parseAndCheckUrl(raw: string, previous?: URL, hostPolicy?: SafeFetchOptions['hostPolicy']): URL {
  let url: URL;
  try {
    url = previous ? new URL(raw, previous) : new URL(raw);
  } catch {
    throw new UnsafeUrlError('URL is not valid');
  }
  if (previous && previous.protocol === 'https:' && url.protocol === 'http:') {
    throw new UnsafeUrlError('Redirect downgrades from https to http');
  }
  if (url.protocol !== 'https:') {
    throw new UnsafeUrlError('Only https URLs are allowed');
  }
  if (url.username || url.password) {
    throw new UnsafeUrlError('URLs with embedded credentials are not allowed');
  }
  if (url.port !== '' && url.port !== '443') {
    throw new UnsafeUrlError('Only the default https port (443) is allowed');
  }
  const host = normalizeHostname(url.hostname);
  if (!host || host === 'localhost' || host.endsWith('.localhost')) {
    throw new UnsafeUrlError('URL host resolves to a local address');
  }
  if (hostPolicy && !hostPolicy(host)) {
    throw new FetchHostNotAllowedError(host, previous !== undefined);
  }
  return url;
}

async function resolveVettedAddress(
  url: URL,
  lookup: NonNullable<SafeFetchDeps['lookup']>,
): Promise<ResolvedAddress> {
  const host = normalizeHostname(url.hostname);
  const literalFamily = isIP(host);
  let addresses: ResolvedAddress[];
  if (literalFamily) {
    addresses = [{ address: host, family: literalFamily }];
  } else {
    try {
      addresses = await lookup(host);
    } catch {
      throw new UrlFetchError('network', `Could not resolve host ${host}`);
    }
  }
  if (addresses.length === 0) {
    throw new UrlFetchError('network', `Could not resolve host ${host}`);
  }
  // Reject if ANY answer is non-public: a mixed answer set is a classic rebinding setup.
  if (addresses.some((a) => isBlockedAddress(a.address))) {
    throw new UnsafeUrlError('URL resolved to a private or reserved address');
  }
  return addresses[0]!;
}

/** Validate an outbound URL and resolve a public address that the request must pin to. */
export async function assertSafeOutboundUrl(
  rawUrl: string,
  lookup: NonNullable<SafeFetchDeps['lookup']> = defaultLookup,
  signal?: AbortSignal,
  hostPolicy?: SafeFetchOptions['hostPolicy'],
): Promise<{ url: URL; address: ResolvedAddress }> {
  const url = parseAndCheckUrl(rawUrl, undefined, hostPolicy);
  const resolving = resolveVettedAddress(url, lookup);
  let address: ResolvedAddress;
  if (signal) {
    if (signal.aborted) throw new UrlFetchError('timeout', 'Timed out resolving URL');
    let onAbort: (() => void) | undefined;
    try {
      address = await Promise.race([
        resolving,
        new Promise<never>((_, reject) => {
          onAbort = () => reject(new UrlFetchError('timeout', 'Timed out resolving URL'));
          signal.addEventListener('abort', onAbort, { once: true });
        }),
      ]);
    } finally {
      if (onAbort) signal.removeEventListener('abort', onAbort);
    }
  } else {
    address = await resolving;
  }
  return { url, address };
}

// ---------------------------------------------------------------------------
// Fetch
// ---------------------------------------------------------------------------

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

function timeoutError(message: string): UrlFetchError {
  return new UrlFetchError('timeout', message);
}

/** Keep asynchronous cleanup and body reads inside the operation-wide deadline. */
function withinTotalDeadline<T>(
  promise: Promise<T>,
  signal: AbortSignal,
  deadlineAt: number,
  message: string,
  expireDeadline: () => void,
): Promise<T> {
  const expired = () => {
    if (signal.aborted) return true;
    if (performance.now() >= deadlineAt) {
      expireDeadline();
      return true;
    }
    return false;
  };
  if (expired()) {
    // The caller starts the operation before passing its promise here. Keep its
    // rejection observed even when the deadline has already elapsed.
    void promise.catch(() => undefined);
    return Promise.reject(timeoutError(message));
  }

  let onAbort: (() => void) | undefined;
  const deadline = new Promise<never>((_resolve, reject) => {
    onAbort = () => reject(timeoutError(message));
    signal.addEventListener('abort', onAbort, { once: true });
    // Cover an abort between the initial check and listener registration.
    if (signal.aborted) onAbort();
  });

  return Promise.race([promise, deadline]).then((value) => {
    if (expired()) throw timeoutError(message);
    return value;
  }, (error: unknown) => {
    if (expired()) throw timeoutError(message);
    throw error;
  }).finally(() => {
    if (onAbort) signal.removeEventListener('abort', onAbort);
  });
}

function megabytes(bytes: number): string {
  const mb = bytes / (1024 * 1024);
  return `${Number.isInteger(mb) ? mb : mb.toFixed(1)} MB`;
}

export async function safeFetch(
  rawUrl: string,
  options: SafeFetchOptions,
  deps: SafeFetchDeps = {},
): Promise<SafeFetchResult> {
  const lookup = deps.lookup ?? defaultLookup;
  const doFetch = deps.fetch ?? defaultFetch;
  const connectTimeoutMs = options.connectTimeoutMs ?? SAFE_FETCH_DEFAULTS.connectTimeoutMs;
  const totalTimeoutMs = options.totalTimeoutMs ?? SAFE_FETCH_DEFAULTS.totalTimeoutMs;
  const maxRedirects = options.maxRedirects ?? SAFE_FETCH_DEFAULTS.maxRedirects;
  const tooLarge = () =>
    new UrlFetchError('too_large', `Download exceeded ${megabytes(options.maxBytes)}`);

  const total = new AbortController();
  const totalDeadlineAt = performance.now() + totalTimeoutMs;
  let timedOut = false;
  const expireTotal = () => {
    timedOut = true;
    total.abort();
  };
  const isTotalExpired = () => {
    if (total.signal.aborted) return true;
    if (performance.now() >= totalDeadlineAt) {
      expireTotal();
      return true;
    }
    return false;
  };
  const totalTimer = setTimeout(expireTotal, totalTimeoutMs);

  try {
    let url = parseAndCheckUrl(rawUrl, undefined, options.hostPolicy);

    for (let hop = 0; ; hop += 1) {
      if (isTotalExpired()) throw timeoutError('Timed out fetching URL');
      // The per-hop budget covers DNS validation and connection establishment.
      const hopController = new AbortController();
      const onTotalAbort = () => hopController.abort();
      if (total.signal.aborted) hopController.abort();
      else total.signal.addEventListener('abort', onTotalAbort, { once: true });
      const connectTimer = setTimeout(() => {
        timedOut = true;
        hopController.abort();
      }, connectTimeoutMs);

      // Keep the safety assertion next to the connection decision: the returned address
      // is the one supplied to the pinned transport below, closing the DNS rebinding gap.
      let pin: ResolvedAddress;
      try {
        ({ address: pin } = await assertSafeOutboundUrl(url.toString(), lookup, hopController.signal, options.hostPolicy));
        if (isTotalExpired()) {
          throw timeoutError('Timed out resolving URL');
        }
      } catch (error) {
        clearTimeout(connectTimer);
        isTotalExpired();
        total.signal.removeEventListener('abort', onTotalAbort);
        if (timedOut || hopController.signal.aborted || total.signal.aborted) {
          throw new UrlFetchError('timeout', 'Timed out resolving URL');
        }
        throw error;
      }

      let response: Response;
      try {
        response = await withinTotalDeadline(doFetch(
          url.toString(),
          {
            method: 'GET',
            headers: { accept: '*/*', 'user-agent': 'alga-psa-file-fetch/1' },
            redirect: 'manual',
            signal: hopController.signal,
          },
          pin,
        ), total.signal, totalDeadlineAt, 'Timed out fetching URL', expireTotal);
        if (isTotalExpired()) {
          void response.body?.cancel().catch(() => undefined);
          throw timeoutError('Timed out fetching URL');
        }
      } catch (error) {
        isTotalExpired();
        total.signal.removeEventListener('abort', onTotalAbort);
        if (timedOut || hopController.signal.aborted || total.signal.aborted) {
          throw new UrlFetchError('timeout', 'Timed out fetching URL');
        }
        if (error instanceof UnsafeUrlError || error instanceof UrlFetchError) throw error;
        throw new UrlFetchError('network', `Could not fetch URL from ${normalizeHostname(url.hostname)}`);
      } finally {
        clearTimeout(connectTimer);
      }

      try {
        if (REDIRECT_STATUSES.has(response.status)) {
          if (response.body) {
            await withinTotalDeadline(
              response.body.cancel().catch(() => undefined),
              total.signal,
              totalDeadlineAt,
              'Timed out following redirect',
              expireTotal,
            );
          }
          if (isTotalExpired()) throw timeoutError('Timed out following redirect');
          const location = response.headers.get('location');
          if (!location) {
            throw new UrlFetchError('bad_redirect', 'Redirect response had no Location header', response.status);
          }
          if (hop >= maxRedirects) {
            throw new UrlFetchError('too_many_redirects', `Too many redirects (limit ${maxRedirects})`);
          }
          url = parseAndCheckUrl(location, url, options.hostPolicy);
          continue;
        }

        if (response.status < 200 || response.status > 299) {
          if (response.body) {
            await withinTotalDeadline(
              response.body.cancel().catch(() => undefined),
              total.signal,
              totalDeadlineAt,
              'Timed out downloading URL',
              expireTotal,
            );
          }
          if (isTotalExpired()) throw timeoutError('Timed out downloading URL');
          throw new UrlFetchError('status', `Remote server returned ${response.status}`, response.status);
        }

        const declared = response.headers.get('content-length');
        if (declared !== null && /^\d+$/.test(declared) && Number(declared) > options.maxBytes) {
          if (response.body) {
            await withinTotalDeadline(
              response.body.cancel().catch(() => undefined),
              total.signal,
              totalDeadlineAt,
              'Timed out downloading URL',
              expireTotal,
            );
          }
          if (isTotalExpired()) throw timeoutError('Timed out downloading URL');
          throw tooLarge();
        }

        const chunks: Buffer[] = [];
        let received = 0;
        if (response.body) {
          const reader = response.body.getReader();
          try {
            for (;;) {
              const { done, value } = await withinTotalDeadline(
                reader.read(),
                total.signal,
                totalDeadlineAt,
                'Timed out downloading URL',
                expireTotal,
              );
              if (done) break;
              received += value.byteLength;
              if (received > options.maxBytes) {
                await withinTotalDeadline(
                  reader.cancel().catch(() => undefined),
                  total.signal,
                  totalDeadlineAt,
                  'Timed out cancelling oversized download',
                  expireTotal,
                );
                throw tooLarge();
              }
              chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
            }
          } catch (error) {
            if (error instanceof UrlFetchError || error instanceof UnsafeUrlError) throw error;
            if (timedOut || total.signal.aborted) {
              throw new UrlFetchError('timeout', 'Timed out downloading URL');
            }
            throw new UrlFetchError('network', 'Download from URL failed');
          }
        }
        return { bytes: Buffer.concat(chunks, received), status: response.status, headers: response.headers };
      } finally {
        total.signal.removeEventListener('abort', onTotalAbort);
      }
    }
  } finally {
    clearTimeout(totalTimer);
    total.abort();
  }
}
