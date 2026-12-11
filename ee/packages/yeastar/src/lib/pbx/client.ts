import logger from '@alga-psa/core/logger';
import {
  getYeastarAccessToken,
  invalidateYeastarToken,
  resolveYeastarPbxCredentials,
  trimBaseUrl,
  YEASTAR_OPENAPI_BASE,
  YEASTAR_USER_AGENT,
  type YeastarFetch,
  type YeastarPbxCredentials,
  type YeastarTokenStore,
} from './token';

const BODY_EXCERPT_MAX = 500;

/**
 * Bounds a response body for errors and logs, and masks anything that looks
 * like a credential (tokens, secrets, passwords).
 */
export function redactYeastarText(text: string, max = BODY_EXCERPT_MAX): string {
  const masked = (text ?? '')
    .replace(/(bearer|basic)\s+[A-Za-z0-9._~+/=-]+/gi, '$1 [redacted]')
    .replace(
      /(["']?(?:client_secret|clientSecret|secret|password|passwd|access_token|refresh_token|token|authorization|api[_-]?key|download_resource_url)["']?\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,&}]+)/gi,
      '$1"[redacted]"',
    )
    .replace(/\s+/g, ' ')
    .trim();
  return masked.length > max ? `${masked.slice(0, max)}…` : masked;
}

export class YeastarPbxError extends Error {
  /** Bounded, credential-redacted excerpt of the PBX response body. */
  public readonly body: string;
  constructor(
    message: string,
    public readonly status: number,
    body: string,
    /** The PBX's own `errcode`, when the request got far enough to carry one. */
    public readonly errcode: number | null = null,
  ) {
    super(message);
    this.name = 'YeastarPbxError';
    this.body = redactYeastarText(body);
  }
}

export type YeastarQuery = Record<string, string | number | boolean | undefined>;

export interface YeastarPbxClient {
  baseUrl: string;
  get<T = unknown>(path: string, query?: YeastarQuery): Promise<T>;
  post<T = unknown>(path: string, body?: unknown, query?: YeastarQuery): Promise<T>;
  /** Raw bytes from an absolute PBX URL (a `download_resource_url`). */
  download(url: string): Promise<Uint8Array>;
  /** A fresh access token, for callers that build their own URL. */
  accessToken(force?: boolean): Promise<string>;
}

export interface CreateYeastarPbxClientOptions {
  credentials?: YeastarPbxCredentials;
  fetchImpl?: YeastarFetch;
  store?: YeastarTokenStore;
  /** Connection probes expect refusals: log them at debug, the caller reports the verdict. */
  expectFailures?: boolean;
}

function buildQuery(accessToken: string, query?: YeastarQuery): string {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query ?? {})) {
    if (value === undefined) continue;
    params.set(key, String(value));
  }
  // The token travels as a query parameter, which is why no request URL may
  // ever be logged: only the path without its query string.
  params.set('access_token', accessToken);
  return `?${params.toString()}`;
}

function joinPath(path: string): string {
  return `${YEASTAR_OPENAPI_BASE}${path.startsWith('/') ? path : `/${path}`}`;
}

function errcodeOf(payload: unknown): number | null {
  if (!payload || typeof payload !== 'object') return null;
  const raw = (payload as Record<string, unknown>).errcode;
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
  if (typeof raw === 'string' && raw.trim() !== '' && Number.isFinite(Number(raw))) return Number(raw);
  return null;
}

function errmsgOf(payload: unknown): string | null {
  if (!payload || typeof payload !== 'object') return null;
  const raw = (payload as Record<string, unknown>).errmsg;
  return typeof raw === 'string' ? raw : null;
}

/**
 * The PBX documents no numeric code for an expired access token, so a token
 * failure is recognised from HTTP 401/403 or an errmsg that names the token.
 * Either way the client forces one refresh and retries the request once.
 */
export function isYeastarTokenFailure(status: number, errcode: number | null, errmsg: string | null): boolean {
  if (status === 401 || status === 403) return true;
  if (errcode === null || errcode === 0) return false;
  return /token/i.test(errmsg ?? '');
}

/**
 * Thin HTTP wrapper around `{baseUrl}/openapi/v1.0/`. Yeastar answers HTTP 200
 * with an `{ errcode, errmsg }` envelope, so a non-zero errcode is an error
 * here even though the transport succeeded.
 */
export async function createYeastarPbxClient(
  tenantId: string,
  options: CreateYeastarPbxClientOptions = {},
): Promise<YeastarPbxClient> {
  const credentials = options.credentials ?? (await resolveYeastarPbxCredentials(tenantId));
  if (!credentials) {
    throw new YeastarPbxError('The PBX API credentials are not configured.', 0, '');
  }
  const baseUrl = trimBaseUrl(credentials.baseUrl);
  const fetchImpl = options.fetchImpl ?? fetch;
  const tokenOptions = { credentials, fetchImpl: options.fetchImpl, store: options.store };

  function logFailure(method: string, path: string, failure: YeastarPbxError): void {
    const log = options.expectFailures ? logger.debug : logger.error;
    log.call(logger, '[Yeastar] PBX request failed', {
      tenantId,
      method,
      // The query string carries the access token and is never logged.
      path: path.split('?')[0],
      status: failure.status,
      errcode: failure.errcode,
      bodyExcerpt: failure.body,
    });
  }

  async function request(
    method: 'GET' | 'POST',
    path: string,
    body: unknown,
    query: YeastarQuery | undefined,
  ): Promise<unknown> {
    let retried = false;
    for (;;) {
      const token = await getYeastarAccessToken(tenantId, { ...tokenOptions, force: retried });
      const headers: Record<string, string> = {
        accept: 'application/json',
        'user-agent': YEASTAR_USER_AGENT,
      };
      let init: RequestInit = { method, headers };
      if (body !== undefined) {
        headers['content-type'] = 'application/json';
        init = { ...init, body: JSON.stringify(body) };
      }

      let response: Response;
      const url = `${baseUrl}${path}${buildQuery(token, query)}`;
      try {
        response = await fetchImpl(url, init);
      } catch (error) {
        const failure = new YeastarPbxError(
          `Could not reach the PBX: ${error instanceof Error ? error.message : String(error)}`,
          0,
          '',
        );
        logFailure(method, path, failure);
        throw failure;
      }

      const text = await response.text().catch(() => '');
      let payload: unknown = null;
      if (text) {
        try {
          payload = JSON.parse(text);
        } catch {
          payload = text;
        }
      }
      const errcode = errcodeOf(payload);
      const errmsg = errmsgOf(payload);
      const failed = !response.ok || (errcode !== null && errcode !== 0);

      if (failed && !retried && isYeastarTokenFailure(response.status, errcode, errmsg)) {
        retried = true;
        await invalidateYeastarToken(tenantId, options.store);
        continue;
      }
      if (failed) {
        const failure = new YeastarPbxError(
          `PBX ${method} ${path} failed (HTTP ${response.status}${errcode !== null ? `, errcode ${errcode}` : ''})${errmsg ? `: ${errmsg}` : ''}`,
          response.status,
          text,
          errcode,
        );
        logFailure(method, path, failure);
        throw failure;
      }
      return payload;
    }
  }

  return {
    baseUrl,
    get: (path, query) => request('GET', joinPath(path), undefined, query) as any,
    post: (path, body, query) => request('POST', joinPath(path), body ?? {}, query) as any,
    download: async (url: string) => {
      const token = await getYeastarAccessToken(tenantId, tokenOptions);
      const separator = url.includes('?') ? '&' : '?';
      const target = /[?&]access_token=/.test(url) ? url : `${url}${separator}access_token=${encodeURIComponent(token)}`;
      let response: Response;
      try {
        response = await fetchImpl(target, {
          method: 'GET',
          headers: { 'user-agent': YEASTAR_USER_AGENT },
        });
      } catch (error) {
        const failure = new YeastarPbxError(
          `Could not reach the PBX: ${error instanceof Error ? error.message : String(error)}`,
          0,
          '',
        );
        logFailure('GET', new URL(target, baseUrl).pathname, failure);
        throw failure;
      }
      if (!response.ok) {
        const failure = new YeastarPbxError(
          `PBX download failed (HTTP ${response.status})`,
          response.status,
          '',
        );
        logFailure('GET', new URL(target, baseUrl).pathname, failure);
        throw failure;
      }
      return new Uint8Array(await response.arrayBuffer());
    },
    accessToken: (force) => getYeastarAccessToken(tenantId, { ...tokenOptions, force: Boolean(force) }),
  };
}

/** Yeastar list endpoints answer `{ errcode, data: [...] }`; tolerate a bare array. */
export function yeastarListData<T>(payload: unknown): T[] {
  if (Array.isArray(payload)) return payload as T[];
  if (payload && typeof payload === 'object' && Array.isArray((payload as any).data)) {
    return (payload as any).data as T[];
  }
  return [];
}
