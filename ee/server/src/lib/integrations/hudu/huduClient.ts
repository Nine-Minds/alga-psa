/**
 * Hudu API Client
 *
 * A TypeScript client for the Hudu REST API v1 (pull-only, Phase 1). Hudu auth is
 * `x-api-key` header + per-instance base URL (NOT OAuth) — simpler than NinjaOne;
 * there is no token refresh. Mirrors the axios-client + factory style of
 * ninjaOneClient.ts but adds Hudu-specific page pagination (fixed 25/page),
 * 429/5xx backoff, and typed error mapping into a discriminated result type.
 *
 * SECURITY: the api key and any password value are never logged and are redacted
 * from every error surfaced by this client. List payloads carry metadata only.
 */

import axios, { AxiosInstance, AxiosError } from 'axios';
import { Agent as HttpAgent } from 'node:http';
import { Agent as HttpsAgent } from 'node:https';
import { Readable } from 'node:stream';
import {
  assertResponseLength, guardedOutboundLookup, isOutboundRedirect, OutboundRedirectError,
  readBoundedText, ResponseTooLargeError, type LookupFn,
} from '@alga-psa/core/net/safeFetch';
import { buildHuduApiBaseUrl, huduOutboundPolicy } from './outboundUrl';
export { buildHuduApiBaseUrl } from './outboundUrl';
import logger from '@alga-psa/core/logger';
import type { Knex } from 'knex';
import { resolveHuduCredentials, type HuduCredentials, type HuduConnectionBinding } from './secrets';
import type {
  HuduResource,
  HuduCompany,
  HuduAsset,
  HuduAssetLayout,
  HuduAssetLayoutDetail,
  HuduAssetWriteInput,
  HuduArticle,
  HuduArticleWriteInput,
  HuduAssetPassword,
  HuduAssetPasswordWriteInput,
} from './contracts';

const DEFAULT_TIMEOUT = 30000; // 30 seconds
// A 25-record page may include rich-text articles or large custom fields.
const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
const MAX_COLLECTION_BYTES = 64 * 1024 * 1024;
const MAX_COLLECTION_RECORDS = 25_000;
const HUDU_PAGE_SIZE = 25; // Hudu pages are a fixed 25 items.

export interface HuduRetryOptions {
  /** Total attempts per request, including the first. */
  maxAttempts: number;
  /** Base delay (ms) for exponential backoff when no Retry-After is present. */
  baseDelayMs: number;
  /** Cap on any single backoff delay (ms). */
  maxDelayMs: number;
  /** Random jitter (ms) added on top of every backoff delay. */
  maxJitterMs: number;
}

/** Defaults for rate-limit / transient-error backoff. Overridable for tests. */
export const DEFAULT_RETRY_OPTIONS: HuduRetryOptions = {
  maxAttempts: 4,
  baseDelayMs: 1000,
  maxDelayMs: 60000,
  maxJitterMs: 250,
};

/**
 * Domain resource name -> Hudu API resource name. Callers use the domain name;
 * the client hits the real endpoint. Covers the UI-label naming traps.
 */
export const HUDU_RESOURCE_MAP = {
  companies: 'companies',
  assets: 'assets',
  articles: 'articles',
  asset_layouts: 'asset_layouts',
  passwords: 'asset_passwords',
  processes: 'procedures',
} as const;

export type HuduDomainResource = keyof typeof HUDU_RESOURCE_MAP;

/** Resolve a domain resource name to its Hudu API resource name. */
export function mapHuduResource(resource: HuduDomainResource | HuduResource): string {
  if (resource in HUDU_RESOURCE_MAP) {
    return HUDU_RESOURCE_MAP[resource as HuduDomainResource];
  }
  // Already an API resource name (companies/assets/articles/asset_passwords).
  return resource;
}

/** Discriminated typed result for a Hudu call. */
export type HuduErrorKind =
  | 'invalid_key' // 401
  | 'no_password_access' // 403
  | 'not_found' // 404
  | 'validation' // 422
  | 'rate_limited' // 429 (after retries exhausted)
  | 'server_error' // 5xx (after retries exhausted)
  | 'network_error' // no response (timeout/DNS/etc.)
  | 'redirect-blocked'
  | 'invalid_response'
  | 'unknown';

export interface HuduError {
  kind: HuduErrorKind;
  /** HTTP status when one was received. */
  status?: number;
  /** Redacted, human-readable summary. Never contains the key or a password. */
  message: string;
}

export type HuduResult<T> =
  | { ok: true; data: T }
  | { ok: false; error: HuduError };

export class HuduRequestError extends Error {
  readonly hudu: HuduError;
  constructor(error: HuduError) {
    super(error.message);
    this.name = 'HuduRequestError';
    this.hudu = error;
  }
}

export interface HuduClientConfig {
  tenantId?: string;
  credentials: HuduCredentials;
  retryOptions?: Partial<HuduRetryOptions>;
  lookup?: LookupFn;
  /** Injectable sleep — tests pass a no-op to keep backoff instant. */
  sleep?: (ms: number) => Promise<void>;
}

export interface HuduValidationResult {
  ok: boolean;
  /** True when the key can read companies. */
  connected: boolean;
  /** True when the key also has password (asset_passwords) access. */
  passwordAccess: boolean;
  /** Present when the connection itself failed (not when only passwords are denied). */
  error?: HuduError;
}

const defaultSleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Shape an asset write body for the Hudu API: `custom_fields` goes over the
 * wire as a one-element ARRAY of label→value pairs (Hudu's setter takes
 * `attr.first`; a bare object is rejected with "use [ ] not { }"). An empty or
 * absent map omits the key entirely so a plain rename never clears fields.
 */
function toAssetWriteBody(input: Partial<HuduAssetWriteInput>): Record<string, unknown> {
  const { custom_fields: customFields, ...rest } = input;
  const body: Record<string, unknown> = { ...rest };
  if (customFields && Object.keys(customFields).length > 0) {
    body.custom_fields = [customFields];
  }
  return body;
}

export class HuduClient {
  private readonly tenantId?: string;
  private readonly axiosInstance: AxiosInstance;
  private readonly apiKey: string;
  private readonly retryOptions: HuduRetryOptions;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(config: HuduClientConfig) {
    this.tenantId = config.tenantId;
    this.apiKey = config.credentials.apiKey;
    this.retryOptions = { ...DEFAULT_RETRY_OPTIONS, ...config.retryOptions };
    this.sleep = config.sleep ?? defaultSleep;

    const lookup = guardedOutboundLookup({ ...huduOutboundPolicy(), lookup: config.lookup });
    this.axiosInstance = axios.create({
      adapter: 'http',
      proxy: false,
      httpAgent: new HttpAgent({ lookup, keepAlive: false }),
      httpsAgent: new HttpsAgent({ lookup, keepAlive: false, rejectUnauthorized: true }),
      maxRedirects: 0,
      allowAbsoluteUrls: false,
      maxContentLength: MAX_RESPONSE_BYTES,
      responseType: 'stream',
      baseURL: buildHuduApiBaseUrl(config.credentials.baseUrl),
      timeout: DEFAULT_TIMEOUT,
      headers: {
        'x-api-key': config.credentials.apiKey,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
    });
  }

  // ============ Collection fetches (paginated) ============

  async getCompanies(params: Record<string, string | number> = {}): Promise<HuduCompany[]> {
    return this.fetchAllPages<HuduCompany>('companies', 'companies', params);
  }

  async getAssets(companyId: number, params: Record<string, string | number> = {}): Promise<HuduAsset[]> {
    return this.fetchAllPages<HuduAsset>('assets', 'assets', { company_id: companyId, ...params });
  }

  async getArticles(companyId: number, params: Record<string, string | number> = {}): Promise<HuduArticle[]> {
    return this.fetchAllPages<HuduArticle>('articles', 'articles', { company_id: companyId, ...params });
  }

  async getAssetPasswords(
    companyId: number,
    params: Record<string, string | number> = {}
  ): Promise<HuduAssetPassword[]> {
    return this.fetchAllPages<HuduAssetPassword>('passwords', 'asset_passwords', {
      company_id: companyId,
      ...params,
    });
  }

  /** Single asset_password reveal (plaintext). Caller must never persist/log the value. */
  async getAssetPassword(id: number): Promise<HuduAssetPassword> {
    const data = await this.request<{ asset_password: HuduAssetPassword }>(
      'get',
      `/asset_passwords/${id}`
    );
    return data.asset_password;
  }

  /**
   * Create an asset_password (write-through). The value-bearing fields
   * (`password`, `otp_secret`) are only ever sent over the wire and are never
   * logged or cached. Returns the created record (metadata + echo of inputs).
   */
  async createAssetPassword(input: HuduAssetPasswordWriteInput): Promise<HuduAssetPassword> {
    const data = await this.request<{ asset_password: HuduAssetPassword }>(
      'post',
      '/asset_passwords',
      undefined,
      { asset_password: input }
    );
    return data.asset_password;
  }

  /** Update an asset_password in place. Same wire contract as create. */
  async updateAssetPassword(id: number, input: Partial<HuduAssetPasswordWriteInput>): Promise<HuduAssetPassword> {
    const data = await this.request<{ asset_password: HuduAssetPassword }>(
      'put',
      `/asset_passwords/${id}`,
      undefined,
      { asset_password: input }
    );
    return data.asset_password;
  }

  /** Delete an asset_password. Errors map to the usual typed Hudu kinds. */
  async deleteAssetPassword(id: number): Promise<void> {
    await this.request<Record<string, never>>('delete', `/asset_passwords/${id}`);
  }

  // ============ Asset writes (Phase 3, two-way sync) ============

  /**
   * Create an asset under a company. Hudu's create endpoint is company-scoped
   * (`POST /companies/{company_id}/assets`) and expects the record under an
   * `asset` root; `custom_fields` must be an ARRAY holding one label→value
   * object (Hudu reads `attr.first`).
   */
  async createAsset(companyId: number, input: HuduAssetWriteInput): Promise<HuduAsset> {
    const data = await this.request<{ asset: HuduAsset }>(
      'post',
      `/companies/${companyId}/assets`,
      undefined,
      { asset: toAssetWriteBody(input) }
    );
    return data.asset;
  }

  /** Update an asset in place (company-scoped, same wire contract as create). */
  async updateAsset(
    companyId: number,
    assetId: number,
    input: Partial<HuduAssetWriteInput>
  ): Promise<HuduAsset> {
    const data = await this.request<{ asset: HuduAsset }>(
      'put',
      `/companies/${companyId}/assets/${assetId}`,
      undefined,
      { asset: toAssetWriteBody(input) }
    );
    return data.asset;
  }

  /** Archive (soft-delete) an asset. Hudu exposes no destructive delete here by design. */
  async archiveAsset(companyId: number, assetId: number): Promise<HuduAsset> {
    const data = await this.request<{ asset: HuduAsset }>(
      'put',
      `/companies/${companyId}/assets/${assetId}/archive`
    );
    return data.asset;
  }

  // ============ Article writes (Phase 3, two-way sync) ============

  /** One article WITH its body content. */
  async getArticle(id: number): Promise<HuduArticle> {
    const data = await this.request<{ article: HuduArticle }>('get', `/articles/${id}`);
    return data.article;
  }

  /** Create a KB article. Omit company_id for the central (global) KB. */
  async createArticle(input: HuduArticleWriteInput): Promise<HuduArticle> {
    const data = await this.request<{ article: HuduArticle }>('post', '/articles', undefined, {
      article: input,
    });
    return data.article;
  }

  /** Update a KB article in place. */
  async updateArticle(id: number, input: Partial<HuduArticleWriteInput>): Promise<HuduArticle> {
    const data = await this.request<{ article: HuduArticle }>('put', `/articles/${id}`, undefined, {
      article: input,
    });
    return data.article;
  }

  /** Archive a KB article (never deleted — AlgaPSA mappings go `stale` instead). */
  async archiveArticle(id: number): Promise<HuduArticle> {
    const data = await this.request<{ article: HuduArticle }>('put', `/articles/${id}/archive`);
    return data.article;
  }

  /**
   * EVERY asset layout, as minimal {id, name} reference entries.
   *
   * Paginated like any other Hudu collection: the single-request version
   * returned the first 25 only, so on an instance with more layouts than that
   * the ones past the 25th could not be designated as contacts, picked for the
   * contact sync, or mapped to an asset type at all — they simply were not in
   * the list.
   */
  async listAssetLayouts(): Promise<HuduAssetLayout[]> {
    const layouts = await this.fetchAllPages<HuduAssetLayout>('asset_layouts', 'asset_layouts');
    return layouts.map((layout) => ({ id: layout.id, name: layout.name }));
  }

  /** One asset layout WITH its field definitions (F316 create-type source). */
  async getAssetLayout(id: number): Promise<HuduAssetLayoutDetail> {
    const data = await this.request<{ asset_layout: HuduAssetLayoutDetail }>(
      'get',
      `/asset_layouts/${id}`
    );
    return data.asset_layout;
  }

  /**
   * One global page of articles (no company_id). `search` does case-insensitive
   * partial name matching on the Hudu side (`name` is exact-only); omitted when empty.
   * Never loops pages — callers paginate.
   */
  async listAllArticles({ page = 1, search }: { page?: number; search?: string } = {}): Promise<HuduArticle[]> {
    const params: Record<string, string | number> = { page };
    const term = search?.trim();
    if (term) params.search = term;

    const data = await this.request<{ articles: HuduArticle[] }>('get', '/articles', params);
    return Array.isArray(data?.articles) ? data.articles : [];
  }

  /**
   * Fetch every page of a collection. Hudu pages are a fixed 25 items; a page
   * returning < 25 items (or empty) is the last page. The collection is keyed by
   * the plural resource name in the response body.
   */
  async fetchAllPages<T>(
    domainResource: HuduDomainResource,
    responseKey: string,
    params: Record<string, string | number> = {}
  ): Promise<T[]> {
    const endpoint = `/${mapHuduResource(domainResource)}`;
    const items: T[] = [];
    const budget = { remaining: MAX_COLLECTION_BYTES };
    for (let page = 1; ; page += 1) {
      const body = await this.request<Record<string, unknown>>('get', endpoint, {
        ...params,
        page,
      }, undefined, budget);

      const pageItems = (Array.isArray(body?.[responseKey]) ? body[responseKey] : []) as T[];
      if (pageItems.length > HUDU_PAGE_SIZE || items.length + pageItems.length > MAX_COLLECTION_RECORDS) {
        throw new HuduRequestError({ kind: 'invalid_response', message: 'Hudu collection exceeded the page or record limit.' });
      }
      items.push(...pageItems);

      if (pageItems.length < HUDU_PAGE_SIZE) return items;
    }
  }

  /**
   * Validate the connection: GET /companies?page=1 must succeed, and probe
   * /asset_passwords?page=1 to detect password-access capability. A 403 on the
   * probe means the key lacks password access (not an error) — passwordAccess=false.
   */
  async validateConnection(): Promise<HuduValidationResult> {
    try {
      const body = await this.request<{ companies?: unknown }>('get', '/companies', { page: 1 });
      if (!Array.isArray(body?.companies) || body.companies.length > HUDU_PAGE_SIZE || body.companies.some((company) =>
        !company || typeof company !== 'object' || Array.isArray(company)
        || !Number.isInteger(company.id)
      )) {
        throw new HuduRequestError({ kind: 'invalid_response', message: 'Hudu returned an unexpected companies response.' });
      }
    } catch (error) {
      const huduError = error instanceof HuduRequestError ? error.hudu : toHuduError(error);
      return { ok: false, connected: false, passwordAccess: false, error: huduError };
    }

    let passwordAccess = false;
    try {
      await this.request<Record<string, unknown>>('get', '/asset_passwords', { page: 1 });
      passwordAccess = true;
    } catch (error) {
      const huduError = error instanceof HuduRequestError ? error.hudu : toHuduError(error);
      // 403 => key simply lacks password access; surface ok with the capability off.
      if (huduError.kind === 'redirect-blocked' || huduError.kind === 'invalid_response') {
        return { ok: false, connected: false, passwordAccess: false, error: huduError };
      }
      if (huduError.kind !== 'no_password_access') {
        // Any other failure on the probe is non-fatal for "connected"; log redacted.
        logger.warn('[HuduClient] asset_passwords probe failed', this.redactLog(huduError));
      }
      passwordAccess = false;
    }

    return { ok: true, connected: true, passwordAccess };
  }

  /**
   * Core request with rate-limit/transient retry and typed error mapping.
   * Throws HuduRequestError (carrying a redacted HuduError) on failure.
   *
   * RETRY SAFETY: POST is non-idempotent — a 5xx/timeout can mean the server
   * accepted the record but the response was lost, so a blind retry would
   * create a duplicate. POST therefore retries ONLY on 429 (a rate-limit
   * rejection, raised before the request is accepted — the record cannot have
   * been created). Any other POST failure fails immediately, surfaced with a
   * clear no-retry message so the caller can verify/clean up instead of
   * duplicating. GET/PUT/DELETE keep the full retry behavior.
   */
  private async request<T>(
    method: 'get' | 'post' | 'put' | 'delete',
    url: string,
    params?: Record<string, string | number>,
    data?: unknown,
    budget?: { remaining: number }
  ): Promise<T> {
    let attempt = 0;

    for (;;) {
      attempt += 1;
      try {
        const response = await this.axiosInstance.request<T | Readable>({
          method, url, params, data, signal: AbortSignal.timeout(DEFAULT_TIMEOUT),
        });
        if (isOutboundRedirect(response.status)) {
          cancelHuduResponse(response);
          throw new HuduRequestError(redirectBlocked(response.status));
        }
        const length = response.headers?.['content-length'];
        const limit = Math.min(MAX_RESPONSE_BYTES, budget?.remaining ?? MAX_RESPONSE_BYTES);
        let text: string | undefined;
        if (response.data instanceof Readable) {
          const stream = response.data;
          text = await readBoundedText(stream, length, limit, () => cancelHuduResponse(response));
        } else {
          // An injected adapter can supply decoded JSON directly.
          assertResponseLength(length, limit);
          text = typeof response.data === 'string' ? response.data : JSON.stringify(response.data);
          assertResponseLength(Buffer.byteLength(text ?? ''), limit);
        }
        if (budget) budget.remaining -= Buffer.byteLength(text ?? '');
        return parseHuduResponse<T>(text);

      } catch (error) {
        const huduError = toHuduError(error);
        const status = huduError.status;
        const retryable = status === 429 || (status !== undefined && status >= 500);
        // POST may only blind-retry a 429 (never accepted, so never processed).
        const retryableForMethod = method === 'post' ? status === 429 : retryable;

        if (retryableForMethod && attempt < this.retryOptions.maxAttempts) {
          const delay = this.computeBackoffDelay(error, attempt, status);
          logger.warn('[HuduClient] retrying after retryable error', {
            ...this.redactLog(huduError),
            attempt,
            delayMs: delay,
          });
          await this.sleep(delay);
          continue;
        }

        if (method === 'post' && !retryableForMethod && huduError.kind !== 'redirect-blocked') {
          // Non-idempotent create: never re-send. The record may or may not
          // exist in Hudu; fail loudly so the caller can verify rather than
          // risk a duplicate.
          logger.error('[HuduClient] create failed and was NOT retried', this.redactLog(huduError));
          throw new HuduRequestError({
            ...huduError,
            message:
              `${huduError.message} The create was NOT retried to avoid a duplicate Hudu record: ` +
              `the request may have been accepted despite the failure. List the Hudu records for ` +
              `this resource to confirm whether it exists, and remove any duplicate before retrying.`,
          });
        }

        logger.error('[HuduClient] request failed', this.redactLog(huduError));
        throw new HuduRequestError(huduError);
      }
    }
  }

  /**
   * Backoff delay (ms): on 429 honor Retry-After (seconds) when present, else
   * exponential backoff on attempt count; always add jitter and cap the result.
   */
  private computeBackoffDelay(error: unknown, attempt: number, status?: number): number {
    let base: number;

    const retryAfterMs = status === 429 ? parseRetryAfter(error) : undefined;
    if (retryAfterMs !== undefined) {
      base = retryAfterMs;
    } else {
      // Exponential: baseDelay * 2^(attempt-1).
      base = this.retryOptions.baseDelayMs * 2 ** (attempt - 1);
    }

    const jitter = Math.floor(Math.random() * (this.retryOptions.maxJitterMs + 1));
    return Math.min(base + jitter, this.retryOptions.maxDelayMs);
  }

  /** Build a log-safe object that can never contain the api key. */
  private redactLog(error: HuduError): Record<string, unknown> {
    return {
      tenantId: this.tenantId,
      kind: error.kind,
      status: error.status,
      message: redactSecret(error.message, this.apiKey),
    };
  }
}

/**
 * Map any thrown value into a typed, redacted HuduError. Never includes the api
 * key, request headers, or response bodies (which could carry a password value).
 */
function cancelHuduResponse(response: { data?: unknown; request?: { destroy?: () => void } }): void {
  if (response.data instanceof Readable) {
    response.data.destroy();
    // Axios may wrap the response in an async generator. Destroy the request
    // too, since an unread wrapper can close without closing its source.
    response.request?.destroy?.();
  }
}

function parseHuduResponse<T>(text?: string): T {
  try {
    return (text ? JSON.parse(text) : {}) as T;
  } catch {
    throw new HuduRequestError({ kind: 'invalid_response', message: 'Hudu returned a non-JSON response.' });
  }
}

function redirectBlocked(status: number): HuduError {
  return { kind: 'redirect-blocked', status, message: new OutboundRedirectError().message };
}

export function toHuduError(error: unknown): HuduError {
  if (error instanceof HuduRequestError) return error.hudu;
  if (error instanceof ResponseTooLargeError) {
    return { kind: 'invalid_response', message: 'Hudu response exceeded the size limit.' };
  }
  if (axios.isAxiosError(error)) {
    if (error.response) cancelHuduResponse(error.response);
    const status = error.response?.status;

    if (status !== undefined && isOutboundRedirect(status)) return redirectBlocked(status);
    if (error.code === 'ERR_BAD_RESPONSE' && status === undefined) {
      return { kind: 'invalid_response', message: 'Hudu response could not be read within the size limit.' };
    }
    if (status === undefined) {
      // No response: timeout / DNS / connection reset.
      return {
        kind: 'network_error',
        message: 'Unable to reach the Hudu endpoint.',
      };
    }

    return { kind: classifyStatus(status), status, message: messageForStatus(status) };
  }

  return { kind: 'unknown', message: 'Unexpected Hudu client error.' };
}

function classifyStatus(status: number): HuduErrorKind {
  switch (status) {
    case 401:
      return 'invalid_key';
    case 403:
      return 'no_password_access';
    case 404:
      return 'not_found';
    case 422:
      return 'validation';
    case 429:
      return 'rate_limited';
    default:
      return status >= 500 ? 'server_error' : 'unknown';
  }
}

function messageForStatus(status: number): string {
  switch (status) {
    case 401:
      return 'Hudu rejected the API key (401). Verify the key and base URL.';
    case 403:
      return 'Hudu API key lacks password access (403).';
    case 404:
      return 'Hudu resource not found (404). Verify the base URL or id.';
    case 422:
      return 'Hudu rejected the request (422 validation).';
    case 429:
      return 'Hudu rate limit exceeded (429).';
    default:
      return status >= 500
        ? `Hudu server error (${status}).`
        : `Hudu request failed (${status}).`;
  }
}

/** Parse a Retry-After header (seconds) from an axios error into ms. */
function parseRetryAfter(error: unknown): number | undefined {
  if (!axios.isAxiosError(error)) return undefined;
  const header = (error as AxiosError).response?.headers?.['retry-after'];
  if (header === undefined || header === null) return undefined;
  const seconds = Number(Array.isArray(header) ? header[0] : header);
  if (!Number.isFinite(seconds) || seconds < 0) return undefined;
  return Math.floor(seconds * 1000);
}

/** Remove any occurrence of the secret from a string. */
export function redactSecret(value: string, secret?: string): string {
  if (!secret || secret.length === 0) return value;
  return value.split(secret).join('[REDACTED]');
}

/**
 * Factory: build a HuduClient for a tenant by resolving stored credentials
 * (tenant secret -> env fallback). Mirrors createNinjaOneClient.
 */
export async function createHuduClient(
  tenantId?: string,
  options?: {
    retryOptions?: Partial<HuduRetryOptions>;
    sleep?: (ms: number) => Promise<void>;
    knex?: Knex;
    connection?: HuduConnectionBinding | null;
  }
): Promise<HuduClient> {
  const { knex, connection, ...clientOptions } = options ?? {};
  const credentials = await resolveHuduCredentials(tenantId, knex, connection);
  return new HuduClient({ tenantId, credentials, ...clientOptions });
}
