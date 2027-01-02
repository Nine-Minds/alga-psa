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
import { isIP } from 'node:net';
import { performance } from 'node:perf_hooks';
import { Readable } from 'node:stream';
import { domainToASCII } from 'node:url';
import { Agent, fetch as undiciFetch } from 'undici';
import { isGlobalUnicastAddress } from './publicAddress';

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
  /** Maximum decoded response body size in bytes. */
  maxBytes: number;
  /** Optional Accept header for upstream content negotiation. */
  accept?: string;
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

/** True when an IP literal or DNS answer is outside globally routable unicast (fails closed). */
export function isBlockedAddress(address: string): boolean {
  return !isGlobalUnicastAddress(address);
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
  let res: Response;
  try {
    res = (await undiciFetch(url, {
      method: init.method,
      headers: init.headers,
      redirect: init.redirect,
      signal: init.signal,
      dispatcher: agent,
    })) as unknown as Response;
  } catch (error) {
    void agent.destroy();
    throw error;
  }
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

/** Validate a provider URL and its current DNS answers without opening a connection. */
export async function assertSafeHttpsUrl(rawUrl: string, deps: Pick<SafeFetchDeps, 'lookup'> = {}): Promise<URL> {
  const url = parseAndCheckUrl(rawUrl);
  await resolveVettedAddress(url, deps.lookup ?? defaultLookup);
  return url;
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

interface OpenedResponse {
  /** A 2xx response whose body has not been read. */
  response: Response;
  /** Race a body read or cancel against the operation-wide deadline. */
  withinDeadline<T>(promise: Promise<T>, message: string): Promise<T>;
  /** True once the total budget (or a hop budget) expired or the request was released. */
  aborted(): boolean;
  /** Stops the total-budget timer and aborts the request; idempotent. Call when the body is finished or abandoned. */
  release(): void;
  tooLarge(): UrlFetchError;
}

/**
 * Follow redirects (every hop re-validated) to a 2xx response and hand it back with its body
 * unread. The connect/headers timer is per hop; the total budget keeps running until the
 * caller calls `release()`, so it also bounds the body transfer. The handed-off hop keeps its
 * total-abort listener attached so total expiry still aborts the transport.
 */
async function openResponse(
  rawUrl: string,
  options: SafeFetchOptions,
  deps: SafeFetchDeps,
): Promise<OpenedResponse> {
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
  const release = () => {
    clearTimeout(totalTimer);
    total.abort();
  };
  const withinDeadline = <T>(promise: Promise<T>, message: string) =>
    withinTotalDeadline(promise, total.signal, totalDeadlineAt, message, expireTotal);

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
        response = await withinDeadline(doFetch(
          url.toString(),
          {
            method: 'GET',
            headers: { accept: options.accept ?? '*/*', 'user-agent': 'alga-psa-file-fetch/1' },
            redirect: 'manual',
            signal: hopController.signal,
          },
          pin,
        ), 'Timed out fetching URL');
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

      let handedOff = false;
      try {
        if (REDIRECT_STATUSES.has(response.status)) {
          if (response.body) {
            await withinDeadline(response.body.cancel().catch(() => undefined), 'Timed out following redirect');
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
            await withinDeadline(response.body.cancel().catch(() => undefined), 'Timed out downloading URL');
          }
          if (isTotalExpired()) throw timeoutError('Timed out downloading URL');
          throw new UrlFetchError('status', `Remote server returned ${response.status}`, response.status);
        }

        const declared = response.headers.get('content-length');
        const contentEncoding = response.headers.get('content-encoding');
        if ((!contentEncoding || contentEncoding === 'identity') &&
            declared !== null && /^\d+$/.test(declared) && Number(declared) > options.maxBytes) {
          if (response.body) {
            await withinDeadline(response.body.cancel().catch(() => undefined), 'Timed out downloading URL');
          }
          if (isTotalExpired()) throw timeoutError('Timed out downloading URL');
          throw tooLarge();
        }

        handedOff = true;
        return {
          response,
          withinDeadline,
          aborted: () => timedOut || total.signal.aborted,
          release,
          tooLarge,
        };
      } finally {
        if (!handedOff) total.signal.removeEventListener('abort', onTotalAbort);
      }
    }
  } catch (error) {
    release();
    throw error;
  }
}

function mapBodyError(error: unknown, opened: OpenedResponse): Error {
  if (error instanceof UrlFetchError || error instanceof UnsafeUrlError) return error;
  if (opened.aborted()) return timeoutError('Timed out downloading URL');
  return new UrlFetchError('network', 'Download from URL failed');
}

/** Iterate decoded bytes, cancelling the transfer as soon as a limit is exceeded. */
async function* boundedBody(
  response: Response,
  maxBytes: number,
  withinDeadline: OpenedResponse['withinDeadline'],
  tooLarge: OpenedResponse['tooLarge'],
): AsyncGenerator<Buffer> {
  if (!response.body) return;
  const reader = response.body.getReader();
  let received = 0;
  try {
    for (;;) {
      const { done, value } = await withinDeadline(reader.read(), 'Timed out reading response body');
      if (done) return;
      received += value.byteLength;
      if (received > maxBytes) throw tooLarge();
      if (value.byteLength) yield Buffer.from(value.buffer, value.byteOffset, value.byteLength);
    }
  } finally {
    // Cancellation itself may stall. Initiate it without delaying the caller.
    void reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

async function collectBody(
  response: Response,
  maxBytes: number,
  withinDeadline: OpenedResponse['withinDeadline'],
  tooLarge: OpenedResponse['tooLarge'],
): Promise<Buffer> {
  let bytes = Buffer.alloc(0);
  let offset = 0;
  for await (const chunk of boundedBody(response, maxBytes, withinDeadline, tooLarge)) {
    const needed = offset + chunk.length;
    if (needed > bytes.length) {
      const expanded = Buffer.allocUnsafe(Math.min(maxBytes, Math.max(4096, bytes.length * 2, needed)));
      bytes.copy(expanded, 0, 0, offset);
      bytes = expanded;
    }
    chunk.copy(bytes, offset);
    offset = needed;
  }
  return bytes.subarray(0, offset);
}

/** Fetch a trusted endpoint with one deadline across headers and decoded body. */
export async function fetchBoundedResponse(
  request: (signal: AbortSignal) => Promise<Response>,
  options: { maxBytes: number; timeoutMs: number },
): Promise<SafeFetchResult> {
  const controller = new AbortController();
  const expire = () => controller.abort();
  const deadlineAt = performance.now() + options.timeoutMs;
  const timer = setTimeout(expire, options.timeoutMs);
  const withinDeadline = <T>(promise: Promise<T>, message: string) =>
    withinTotalDeadline(promise, controller.signal, deadlineAt, message, expire);
  try {
    const pending = request(controller.signal).then((response) => {
      if (controller.signal.aborted) void response.body?.cancel().catch(() => undefined);
      return response;
    });
    const response = await withinDeadline(pending, 'Timed out fetching response headers');
    const bytes = await collectBody(response, options.maxBytes, withinDeadline, () =>
      new UrlFetchError('too_large', 'Response too large for the configured byte limit'));
    return { bytes, status: response.status, headers: response.headers };
  } finally {
    clearTimeout(timer);
    expire();
  }
}

export async function safeFetch(
  rawUrl: string,
  options: SafeFetchOptions,
  deps: SafeFetchDeps = {},
): Promise<SafeFetchResult> {
  const opened = await openResponse(rawUrl, options, deps);
  const { response } = opened;
  try {
    const bytes = await collectBody(response, options.maxBytes, opened.withinDeadline, opened.tooLarge);
    return { bytes, status: response.status, headers: response.headers };
  } catch (error) {
    throw mapBodyError(error, opened);
  } finally {
    opened.release();
  }
}

export interface SafeFetchStreamResult {
  /**
   * The response body. Errors with `UrlFetchError('too_large')` the moment more than
   * `maxBytes` have arrived (Content-Length is only an early out), and with
   * `UrlFetchError('timeout')` when the total budget runs out mid-transfer. Destroying it
   * (or reading it to the end) cancels the request and stops the timer.
   */
  stream: Readable;
  status: number;
  headers: Headers;
}

/**
 * `safeFetch` without the buffering: same URL/address/redirect/allowlist policy, same
 * connect and total deadlines and byte cap, but the body is handed back as a stream so the
 * caller can pipe it into storage. Pass a `totalTimeoutMs` sized for the largest transfer.
 */
export async function safeFetchStream(
  rawUrl: string,
  options: SafeFetchOptions,
  deps: SafeFetchDeps = {},
): Promise<SafeFetchStreamResult> {
  const opened = await openResponse(rawUrl, options, deps);
  const { response } = opened;
  const body = response.body;

  async function* guarded(): AsyncGenerator<Buffer> {
    try {
      yield* boundedBody(response, options.maxBytes, opened.withinDeadline, opened.tooLarge);
    } catch (error) {
      throw mapBodyError(error, opened);
    } finally {
      opened.release();
    }
  }

  const stream = Readable.from(guarded(), { objectMode: false });
  // A generator that was never started does not run its `finally`; the timer must still stop.
  stream.once('close', opened.release);
  // Abandoning the stream before reading must also cancel the transfer (no-op once locked).
  stream.once('close', () => void body?.cancel().catch(() => undefined));
  return { stream, status: response.status, headers: response.headers };
}
