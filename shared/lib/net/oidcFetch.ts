/**
 * SSRF-guarded fetch for OpenID Connect endpoints named by tenant settings.
 *
 * Every request must be HTTPS, every DNS answer must be globally routable, the
 * connection is pinned to the checked address, redirects are refused, and time
 * and body size are capped. `OIDC_PRIVATE_TARGET_ALLOWLIST` (deployment-owned,
 * exact hosts) may open RFC 1918 and IPv6 unique-local addresses only.
 *
 * Errors name a reason code and the hostname, never a resolved address, URL path,
 * header or body: they reach server logs through callers and Auth.js.
 */
import dns from 'node:dns/promises';
import { Agent, fetch as undiciFetch } from 'undici';
import {
  createPinnedOutboundLookup,
  isAllowlistedPrivateAddress,
  parseOutboundTargetAllowlist,
  resolveSafeOutboundTarget,
  UnsafeOutboundTargetError,
} from './outboundTarget';
import { isGlobalUnicastAddress } from './publicAddress';

export type OidcFetchReason =
  | 'blocked_target'
  | 'bad_allowlist'
  | 'dns_failure'
  | 'redirect'
  | 'too_large'
  | 'timeout'
  | 'network';

export class OidcFetchError extends Error {
  constructor(readonly reason: OidcFetchReason, readonly hostname: string) {
    super(`OIDC request to ${hostname} refused: ${reason}`);
    this.name = 'OidcFetchError';
  }
}

type ResolvedAddress = { address: string; family: number };

export interface OidcFetchOptions {
  /** Defaults to `OIDC_PRIVATE_TARGET_ALLOWLIST`. Never tenant data. */
  privateTargetAllowlist?: readonly string[];
  /** Overall budget including DNS and body. Default 8 s. */
  timeoutMs?: number;
  /** Body cap for discovery documents. Default 256 KB. */
  maxDiscoveryBytes?: number;
  /** Body cap for other responses. Default 1 MB. */
  maxBytes?: number;
}

export interface OidcFetchDeps {
  lookup?: (hostname: string) => Promise<ResolvedAddress[]>;
  /** One request over a connection that must go to `pin`. */
  transport?: typeof pinnedOidcTransport;
}

const DEFAULT_TIMEOUT_MS = 8000;
const DEFAULT_MAX_DISCOVERY_BYTES = 256 * 1024;
const DEFAULT_MAX_BYTES = 1024 * 1024;

/**
 * Production transport. The URL keeps its hostname, so `Host`, SNI and
 * certificate checks are unchanged; only the address lookup is replaced.
 * `tls.ca` exists for tests against a local server.
 */
export async function pinnedOidcTransport(
  url: string,
  init: RequestInit,
  pin: ResolvedAddress,
  tls: { ca?: string } = {},
): Promise<{ response: Response; close: () => Promise<void> }> {
  const agent = new Agent({
    connect: { ...tls, lookup: createPinnedOutboundLookup(pin) },
    connections: 1,
    pipelining: 0,
  });
  const close = () => agent.destroy();
  try {
    const response = await undiciFetch(url, {
      ...(init as Parameters<typeof undiciFetch>[1]),
      dispatcher: agent,
    });
    return { response: response as unknown as Response, close };
  } catch (error) {
    await close();
    throw error;
  }
}

/** Rejects with `timeout` as soon as `signal` aborts, whatever `work` is doing. */
function withAbort<T>(work: Promise<T>, signal: AbortSignal, hostname: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new OidcFetchError('timeout', hostname));
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
  });
}

function hostnameOf(url: string): string {
  try {
    return new URL(url).hostname;
  } catch {
    return 'invalid-url';
  }
}

/** Apply the address policy to every DNS answer and return the one to pin. */
async function checkTarget(
  url: string,
  options: OidcFetchOptions,
  deps: OidcFetchDeps,
): Promise<ResolvedAddress> {
  const hostname = hostnameOf(url);
  let allowlist: readonly string[];
  try {
    allowlist = options.privateTargetAllowlist ?? parseOutboundTargetAllowlist(
      process.env.OIDC_PRIVATE_TARGET_ALLOWLIST,
      'OIDC_PRIVATE_TARGET_ALLOWLIST',
    );
  } catch {
    throw new OidcFetchError('bad_allowlist', hostname);
  }

  const lookup = deps.lookup ?? ((host: string) => dns.lookup(host, { all: true, verbatim: true }));
  let answers: ResolvedAddress[] = [];
  let resolutionFailed = false;
  let pin: ResolvedAddress;
  try {
    ({ pin } = await resolveSafeOutboundTarget(url, {
      schemes: ['https:'],
      privateTargetAllowlist: allowlist,
      lookup: async (host) => {
        try {
          answers = await lookup(host);
        } catch (error) {
          resolutionFailed = true;
          throw error;
        }
        resolutionFailed = answers.length === 0;
        return answers;
      },
    }));
  } catch (error) {
    if (resolutionFailed) throw new OidcFetchError('dns_failure', hostname);
    if (error instanceof UnsafeOutboundTargetError) throw new OidcFetchError('blocked_target', hostname);
    throw new OidcFetchError('network', hostname);
  }

  // The shared policy admits some IPv6 outside global unicast, so check again,
  // over every answer. IP literals skip the lookup and are covered by the pin.
  const refused = [pin, ...answers].some(({ address }) =>
    !isGlobalUnicastAddress(address) && !isAllowlistedPrivateAddress(hostname, address, allowlist));
  if (refused) throw new OidcFetchError('blocked_target', hostname);
  return pin;
}

async function readCapped(response: Response, maxBytes: number, hostname: string): Promise<Buffer> {
  if (Number(response.headers.get('content-length')) > maxBytes) {
    throw new OidcFetchError('too_large', hostname);
  }
  const chunks: Uint8Array[] = [];
  let received = 0;
  const reader = response.body?.getReader();
  while (reader) {
    const { done, value } = await reader.read();
    if (done) break;
    received += value.byteLength;
    if (received > maxBytes) {
      void reader.cancel().catch(() => undefined);
      throw new OidcFetchError('too_large', hostname);
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks, received);
}

/** Run `work` under the overall budget, also honouring the caller's own signal. */
async function withBudget<T>(
  url: string,
  options: OidcFetchOptions,
  callerSignal: AbortSignal | null | undefined,
  work: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const hostname = hostnameOf(url);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  const signal = callerSignal ? AbortSignal.any([callerSignal, controller.signal]) : controller.signal;
  try {
    return await withAbort(work(signal), signal, hostname);
  } catch (error) {
    if (error instanceof OidcFetchError) throw error;
    // No cause: transport errors carry the address they tried.
    throw new OidcFetchError(signal.aborted ? 'timeout' : 'network', hostname);
  } finally {
    clearTimeout(timer);
  }
}

/** A `fetch` for OIDC discovery and token requests to a tenant-named issuer. */
export function createOidcFetch(options: OidcFetchOptions = {}, deps: OidcFetchDeps = {}) {
  const transport = deps.transport ?? pinnedOidcTransport;

  return async (input: string | URL | Request, init: RequestInit = {}): Promise<Response> => {
    // A Request object would carry method and body this function does not read.
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : '';
    const hostname = hostnameOf(url);

    return withBudget(url, options, init.signal, async (signal) => {
      const pin = await checkTarget(url, options, deps);
      // DNS may have outlived the budget; do not connect after giving up.
      if (signal.aborted) throw new OidcFetchError('timeout', hostname);

      const { response, close } = await transport(url, { ...init, redirect: 'manual', signal }, pin);
      try {
        if (response.status >= 300 && response.status < 400) {
          throw new OidcFetchError('redirect', hostname);
        }
        const isDiscovery = new URL(url).pathname.endsWith('/.well-known/openid-configuration');
        const body = await readCapped(
          response,
          isDiscovery
            ? options.maxDiscoveryBytes ?? DEFAULT_MAX_DISCOVERY_BYTES
            : options.maxBytes ?? DEFAULT_MAX_BYTES,
          hostname,
        );
        // The body is already decoded, so these no longer describe it.
        const headers = new Headers([...response.headers]);
        headers.delete('content-encoding');
        headers.delete('content-length');
        // A global Response: the OAuth library type-checks what it is handed.
        return new Response([204, 205].includes(response.status) ? null : new Uint8Array(body), {
          status: response.status,
          statusText: response.statusText,
          headers,
        });
      } finally {
        void close().catch(() => undefined);
      }
    });
  };
}

/** The same URL and address policy without opening a connection. */
export async function assertOidcEndpoint(
  url: string,
  options: OidcFetchOptions = {},
  deps: OidcFetchDeps = {},
): Promise<void> {
  await withBudget(url, options, undefined, () => checkTarget(url, options, deps));
}
