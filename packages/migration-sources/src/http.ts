/**
 * The paged `GET` client every HTTP puller reads through.
 *
 * Read-only by construction: there is one request method and it is `GET`
 * (the OAuth token request in {@link resolveBearerToken} is the single
 * exception the grant requires). Every URL goes through the shared outbound
 * policy in `@alga-psa/core/net/safeFetch` — HTTPS, public addresses only, the
 * connection pinned to the validated address — and a redirect is refused
 * rather than followed, because the credential is already attached (FR31).
 *
 * Paging links are followed only inside the configured origin and base path,
 * so a source that answers with somebody else's `@odata.nextLink` cannot move
 * the pull, or the credential, anywhere.
 */
import { UnsafeUrlError, type LookupFn } from '@alga-psa/core/net/safeFetch';
import { PullError } from './framework';
import {
  pullOutboundRequest,
  resolvePullTarget,
  type PullOutboundPolicy,
  type PullRequestFn,
} from './transport';

export type PullHttpAuth =
  | { kind: 'apiKey'; header?: string; apiKey: string }
  | { kind: 'basic'; username: string; password: string }
  | { kind: 'oauth-cc'; tokenUrl: string; clientId: string; clientSecret: string; scope?: string };

export interface PullHttpClientOptions {
  /** Service root; every request and paging link must stay under it. */
  baseUrl: string;
  auth: PullHttpAuth;
  outbound?: PullOutboundPolicy;
  /** Injected transport; the default is the pinned, policy-checked one. */
  request?: PullRequestFn;
  lookup?: LookupFn;
  /** Attempts for a retryable status (429/503) before giving up. */
  maxAttempts?: number;
  /** One request's own time limit; a pull has no total limit (FR25). */
  timeoutMs?: number;
  /** Longest a `Retry-After` is honoured; a source asking for an hour is not obeyed. */
  maxRetryDelayMs?: number;
  sleep?: (ms: number) => Promise<void>;
}

const DEFAULT_MAX_ATTEMPTS = 5;
const DEFAULT_TIMEOUT_MS = 60_000;
const DEFAULT_MAX_RETRY_DELAY_MS = 60_000;
const MAX_RESPONSE_BYTES = 64 * 1024 * 1024;

const sleepDefault = (ms: number): Promise<void> => new Promise((resolve) => {
  const timer = setTimeout(resolve, ms);
  timer.unref?.();
});

/** An access token and when it stops being usable. */
interface BearerToken {
  token: string;
  expiresAt: number;
}

export class PullHttpClient {
  private readonly root: URL;
  private readonly options: PullHttpClientOptions;
  private token: BearerToken | null = null;

  constructor(options: PullHttpClientOptions) {
    this.options = options;
    const base = options.baseUrl.replace(/\/+$/, '');
    let root: URL;
    try {
      root = new URL(`${base}/`);
    } catch {
      throw new PullError('source_unreachable', 'The source URL is not a valid URL');
    }
    if (root.protocol !== 'https:') {
      throw new PullError('source_unreachable', 'The source URL must use HTTPS');
    }
    if (root.username || root.password) {
      throw new PullError('source_unreachable', 'The source URL must not embed credentials');
    }
    this.root = root;
  }

  /** The service root, for messages and for building a feed's first page. */
  get baseUrl(): string {
    return this.root.toString().replace(/\/$/, '');
  }

  /**
   * Resolve a request target against the service root and refuse anything that
   * leaves it. Paging links arrive from the source, so this is the boundary.
   */
  resolve(target: string): string {
    let next: URL;
    try {
      next = new URL(target, this.root);
    } catch {
      throw new PullError('source_pull_failed', 'The source returned a paging link that is not a URL');
    }
    if (next.origin !== this.root.origin
      || !next.pathname.startsWith(this.root.pathname)
      || next.username || next.password) {
      throw new PullError('source_pull_failed', 'The source returned a paging link outside its own API; the pull stopped');
    }
    return next.toString();
  }

  async getJson<T = unknown>(target: string, signal: AbortSignal): Promise<T> {
    const body = await this.getText(target, signal);
    try {
      return JSON.parse(body) as T;
    } catch {
      throw new PullError('source_pull_failed', 'The source returned a response that is not JSON');
    }
  }

  /**
   * One `GET`, with the policy applied on the URL, the credential attached and
   * 429/503 retried per `Retry-After` within a bound (FR40).
   */
  async getText(target: string, signal: AbortSignal): Promise<string> {
    const url = this.resolve(target);
    const attempts = this.options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;
    const sleep = this.options.sleep ?? sleepDefault;
    let lastStatus = 0;

    for (let attempt = 1; attempt <= attempts; attempt += 1) {
      if (signal.aborted) throw new PullError('source_pull_failed', 'The pull was cancelled');
      const headers = { accept: 'application/json', ...(await this.authHeaders(signal)) };
      const response = await this.send(url, headers, signal);
      lastStatus = response.status;

      if (response.status >= 300 && response.status < 400) {
        response.destroy?.();
        throw new PullError('source_unreachable',
          'The source answered with a redirect. A pull never follows one, because the request carries credentials; configure the API address the source has moved to.');
      }
      if (response.status === 401) {
        response.destroy?.();
        throw new PullError('source_auth_failed', 'The source refused the credentials for this connection');
      }
      if (response.status === 403) {
        response.destroy?.();
        throw new PullError('source_permission_missing',
          'The source accepted the credentials but refused to return data; the account is missing the read permission the pull needs');
      }
      if (response.status === 404) {
        response.destroy?.();
        throw new PullError('source_feed_missing', `The source has no feed at ${new URL(url).pathname}`);
      }
      if (response.status === 429 || response.status === 503) {
        response.destroy?.();
        if (attempt === attempts) break;
        await sleep(this.retryDelay(response.headers['retry-after'], attempt));
        continue;
      }
      if (response.status < 200 || response.status >= 300) {
        response.destroy?.();
        throw new PullError('source_pull_failed', `The source answered ${response.status}`,
          { retryable: response.status >= 500, httpStatus: response.status });
      }

      const chunks: Buffer[] = [];
      let total = 0;
      for await (const chunk of response.body) {
        total += chunk.byteLength;
        if (total > MAX_RESPONSE_BYTES) {
          response.destroy?.();
          throw new PullError('source_pull_failed', 'One response from the source was larger than a pull accepts');
        }
        chunks.push(Buffer.from(chunk));
      }
      return Buffer.concat(chunks).toString('utf8');
    }

    throw new PullError('source_pull_stalled',
      `The source kept asking the pull to wait (HTTP ${lastStatus}) after ${attempts} attempts`, { retryable: true });
  }

  private retryDelay(retryAfter: string | string[] | undefined, attempt: number): number {
    const max = this.options.maxRetryDelayMs ?? DEFAULT_MAX_RETRY_DELAY_MS;
    const header = Array.isArray(retryAfter) ? retryAfter[0] : retryAfter;
    if (header) {
      const seconds = Number(header);
      if (Number.isFinite(seconds) && seconds >= 0) return Math.min(seconds * 1000, max);
      const date = Date.parse(header);
      if (!Number.isNaN(date)) return Math.min(Math.max(date - Date.now(), 0), max);
    }
    // No usable header: back off anyway, because the source is already saying
    // it is busy (NFR4 — no retry storm).
    return Math.min(1000 * 2 ** (attempt - 1), max);
  }

  private async send(url: string, headers: Record<string, string>, signal: AbortSignal) {
    const request = this.options.request ?? pullOutboundRequest;
    const controller = new AbortController();
    const abort = () => controller.abort();
    signal.addEventListener('abort', abort, { once: true });
    const timer = setTimeout(abort, this.options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
    timer.unref?.();
    try {
      const target = await resolvePullTarget(url, this.options.outbound, this.options.lookup);
      return await request({
        ...target,
        signal: controller.signal,
        method: 'GET',
        headers,
        policy: this.options.outbound,
      });
    } catch (error) {
      throw translateHttpFailure(error, url);
    } finally {
      clearTimeout(timer);
      signal.removeEventListener('abort', abort);
    }
  }

  /** The one place a credential becomes a header. */
  private async authHeaders(signal: AbortSignal): Promise<Record<string, string>> {
    const auth = this.options.auth;
    if (auth.kind === 'apiKey') {
      return { [auth.header ?? 'X-API-Key']: auth.apiKey };
    }
    if (auth.kind === 'basic') {
      const encoded = Buffer.from(`${auth.username}:${auth.password}`, 'utf8').toString('base64');
      return { authorization: `Basic ${encoded}` };
    }
    return { authorization: `Bearer ${await this.resolveBearerToken(auth, signal)}` };
  }

  /**
   * OAuth 2.0 client credentials (FR50). The token request is the only
   * non-`GET` a pull makes and is held to the same outbound policy as every
   * other call: HTTPS, a public address, the connection pinned, no redirect.
   */
  private async resolveBearerToken(
    auth: Extract<PullHttpAuth, { kind: 'oauth-cc' }>,
    signal: AbortSignal,
  ): Promise<string> {
    // A minute of slack, so a token does not expire between the check and the
    // request it was fetched for.
    if (this.token && this.token.expiresAt - 60_000 > Date.now()) return this.token.token;

    const form = new URLSearchParams({
      grant_type: 'client_credentials',
      client_id: auth.clientId,
      client_secret: auth.clientSecret,
      ...(auth.scope ? { scope: auth.scope } : {}),
    });
    const request = this.options.request ?? pullOutboundRequest;
    const controller = new AbortController();
    const abort = () => controller.abort();
    signal.addEventListener('abort', abort, { once: true });
    const timer = setTimeout(abort, this.options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
    timer.unref?.();
    let response;
    try {
      const target = await resolvePullTarget(auth.tokenUrl, this.options.outbound, this.options.lookup);
      response = await request({
        ...target,
        signal: controller.signal,
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
        body: form.toString(),
        policy: this.options.outbound,
      });
    } catch (error) {
      throw translateHttpFailure(error, auth.tokenUrl);
    } finally {
      clearTimeout(timer);
      signal.removeEventListener('abort', abort);
    }

    if (response.status === 401 || response.status === 400) {
      response.destroy?.();
      throw new PullError('source_auth_failed', 'The source refused the client credentials for this connection');
    }
    if (response.status === 403) {
      response.destroy?.();
      throw new PullError('source_permission_missing', 'The client credentials are missing the scope the pull needs');
    }
    if (response.status < 200 || response.status >= 300) {
      response.destroy?.();
      throw new PullError('source_pull_failed', `The token endpoint answered ${response.status}`);
    }
    const chunks: Buffer[] = [];
    for await (const chunk of response.body) chunks.push(Buffer.from(chunk));
    let payload: { access_token?: unknown; expires_in?: unknown };
    try {
      payload = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    } catch {
      throw new PullError('source_pull_failed', 'The token endpoint returned a response that is not JSON');
    }
    if (typeof payload.access_token !== 'string' || payload.access_token.length === 0) {
      throw new PullError('source_auth_failed', 'The token endpoint returned no access token');
    }
    const lifetime = typeof payload.expires_in === 'number' && payload.expires_in > 0 ? payload.expires_in : 300;
    this.token = { token: payload.access_token, expiresAt: Date.now() + lifetime * 1000 };
    return this.token.token;
  }
}

/**
 * Turn a transport failure into the operator's vocabulary. A refused address, a
 * TLS failure and a dead proxy are different problems with different fixes, and
 * none of them is "wrong credentials" (FR34f).
 */
export function translateHttpFailure(error: unknown, url: string): PullError {
  if (error instanceof PullError) return error;
  if (error instanceof UnsafeUrlError) {
    return new PullError('source_address_refused',
      `${url} is not an address a pull may connect to: ${error.message}`);
  }
  const message = error instanceof Error ? error.message : String(error);
  const code = (error as { code?: string } | null)?.code ?? '';
  if (/certificate|self-signed|tls|ssl/i.test(message) || /^(CERT|ERR_TLS|DEPTH_ZERO)/.test(code)) {
    return new PullError('source_tls_failed', `The TLS connection to the source failed: ${message}`);
  }
  if (/aborted|timeout|timed out/i.test(message) || code === 'UND_ERR_CONNECT_TIMEOUT') {
    return new PullError('source_unreachable', `The source did not answer in time: ${message}`, { retryable: true });
  }
  return new PullError('source_unreachable', `The source could not be reached: ${message}`, { retryable: true });
}
