import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  SNIPEIT_PULL_FEEDS,
  type SnipeItFeedDataset,
  type SnipeItFeedName,
  type SnipeItPullFeedSummary,
  type SnipeItPullOptions,
  type SnipeItPullResult,
} from './types';

/**
 * Read-only Snipe-IT REST API v1 puller.
 *
 * Security invariants:
 * - Read-only GET requests only; no mutating HTTP verb exists here.
 * - `redirect: 'error'` prevents `fetch` from forwarding the Bearer token across redirects.
 * - `apiToken` is sent only in the `Authorization` header and is never written
 *   to disk, logs, diagnostics, or thrown error messages.
 * - Pagination follows `limit` + `offset` to completion, bounded by `MAX_PAGES_PER_FEED`.
 */

export const SNIPEIT_DEFAULT_PAGE_SIZE = 500;
const MAX_PAGE_SIZE = 500;
const MAX_PAGES_PER_FEED = 10_000;
const DEFAULT_MAX_RETRIES = 3;
const DEFAULT_RETRY_DELAY_MS = 1000;

interface FeedEndpoint {
  feed: SnipeItFeedName;
  path: string;
  query?: Record<string, string>;
  /**
   * Child feed fetched once per record of `parent` (`path` is relative to the
   * parent id, e.g. `licenses/<id>/seats`). Each row is stamped with
   * `parentKey` so the producer can group rows without trusting row ids.
   */
  parent?: { feed: SnipeItFeedName; segment: string; stampKey: string };
}

const FEED_ENDPOINTS: readonly FeedEndpoint[] = [
  { feed: 'companies', path: 'companies' },
  { feed: 'locations', path: 'locations' },
  { feed: 'users', path: 'users' },
  { feed: 'categories', path: 'categories' },
  { feed: 'manufacturers', path: 'manufacturers' },
  { feed: 'models', path: 'models' },
  { feed: 'statuslabels', path: 'statuslabels' },
  { feed: 'suppliers', path: 'suppliers' },
  { feed: 'hardware', path: 'hardware' },
  { feed: 'activity', path: 'reports/activity', query: { item_type: 'asset' } },
  { feed: 'licenses', path: 'licenses' },
  { feed: 'license_seats', path: 'licenses', parent: { feed: 'licenses', segment: 'seats', stampKey: 'license_id' } },
  { feed: 'accessories', path: 'accessories' },
  { feed: 'accessory_checkouts', path: 'accessories', parent: { feed: 'accessories', segment: 'checkedout', stampKey: 'accessory_id' } },
  { feed: 'consumables', path: 'consumables' },
  { feed: 'consumable_checkouts', path: 'consumables', parent: { feed: 'consumables', segment: 'users', stampKey: 'consumable_id' } },
  { feed: 'components', path: 'components' },
  { feed: 'component_assets', path: 'components', parent: { feed: 'components', segment: 'assets', stampKey: 'component_id' } },
];

export class SnipeItPullError extends Error {
  readonly code:
    | 'invalid_url'
    | 'missing_token'
    | 'auth_failed'
    | 'rate_limited'
    | 'http_error'
    | 'invalid_payload'
    | 'redirect_refused'
    | 'pagination_limit';
  readonly status?: number;

  constructor(
    code:
      | 'invalid_url'
      | 'missing_token'
      | 'auth_failed'
      | 'rate_limited'
      | 'http_error'
      | 'invalid_payload'
      | 'redirect_refused'
      | 'pagination_limit',
    message: string,
    status?: number,
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.name = 'SnipeItPullError';
    this.code = code;
    this.status = status;
  }
}

/**
 * Normalize a Snipe-IT base URL to its `/api/v1` root, rejecting non-HTTP(S)
 * schemes and embedded credentials so tokens/passwords never ride in URLs.
 */
export function normalizeSnipeItApiBaseUrl(rawBaseUrl: string): URL {
  const trimmed = rawBaseUrl.trim().replace(/\/+$/, '');
  if (!trimmed) {
    throw new SnipeItPullError('invalid_url', 'Snipe-IT base URL is required.');
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new SnipeItPullError('invalid_url', 'Snipe-IT base URL is not a valid URL.');
  }
  if (!['https:', 'http:'].includes(parsed.protocol)) {
    throw new SnipeItPullError('invalid_url', 'Snipe-IT base URL must use http:// or https://.');
  }
  if (parsed.username || parsed.password) {
    throw new SnipeItPullError('invalid_url', 'Snipe-IT base URL must not contain embedded credentials.');
  }
  if (parsed.search || parsed.hash) {
    throw new SnipeItPullError('invalid_url', 'Snipe-IT base URL must not contain a query string or fragment.');
  }

  const pathname = parsed.pathname.replace(/\/+$/, '');
  const apiPath = pathname.endsWith('/api/v1') ? `${pathname}/` : `${pathname}/api/v1/`;
  parsed.pathname = apiPath;
  return parsed;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function buildFeedUrl(apiRoot: URL, endpoint: FeedEndpoint, limit: number, offset: number): string {
  const url = new URL(endpoint.path, apiRoot);
  if (endpoint.query) {
    for (const [key, value] of Object.entries(endpoint.query)) {
      url.searchParams.set(key, value);
    }
  }
  url.searchParams.set('limit', String(limit));
  url.searchParams.set('offset', String(offset));
  return url.toString();
}

function emptyDataset(): SnipeItFeedDataset {
  return {
    companies: [],
    locations: [],
    users: [],
    categories: [],
    manufacturers: [],
    models: [],
    statuslabels: [],
    suppliers: [],
    hardware: [],
    activity: [],
    licenses: [],
    license_seats: [],
    accessories: [],
    accessory_checkouts: [],
    consumables: [],
    consumable_checkouts: [],
    components: [],
    component_assets: [],
  };
}

function withholdLicenseProductKey(row: unknown): unknown {
  if (!row || typeof row !== 'object' || Array.isArray(row)) return row;
  const { product_key: productKey, ...rest } = row as Record<string, unknown>;
  const hadKey = typeof productKey === 'string' ? productKey.trim().length > 0 : productKey != null;
  return hadKey ? { ...rest, product_key_withheld: true } : rest;
}

/** Parent ids are interpolated into a URL path, so only plain ids are followed. */
function safePathId(value: unknown): string | null {
  if (typeof value === 'number' && Number.isSafeInteger(value)) return String(value);
  if (typeof value === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(value)) return value;
  return null;
}

/**
 * Pull all part-1 Snipe-IT REST API feeds via paginated read-only GETs.
 * When `outDir` is set, writes each feed to `<outDir>/<feed>.json` without any
 * credential material.
 */
export async function pullSnipeItFeeds(options: SnipeItPullOptions): Promise<SnipeItPullResult> {
  const apiRoot = normalizeSnipeItApiBaseUrl(options.baseUrl);
  const apiToken = options.apiToken.trim();
  if (!apiToken) {
    throw new SnipeItPullError('missing_token', 'Snipe-IT API token is required.');
  }

  const pageSize = options.pageSize ?? SNIPEIT_DEFAULT_PAGE_SIZE;
  if (!Number.isSafeInteger(pageSize) || pageSize < 1 || pageSize > MAX_PAGE_SIZE) {
    throw new SnipeItPullError(
      'invalid_url',
      `Page size must be a whole number between 1 and ${MAX_PAGE_SIZE}; received ${String(pageSize)}.`,
    );
  }

  const doFetch = options.fetchImpl ?? globalThis.fetch;
  if (typeof doFetch !== 'function') {
    throw new Error('No fetch implementation is available in this runtime.');
  }

  const maxRetries = options.maxRetries ?? DEFAULT_MAX_RETRIES;
  const retryDelayMs = options.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS;
  const log = options.log ?? (() => undefined);

  // The single place the API token becomes an Authorization header.
  const headers: Record<string, string> = {
    Authorization: `Bearer ${apiToken}`,
    Accept: 'application/json',
  };

  if (options.outDir) {
    await mkdir(options.outDir, { recursive: true });
  }

  const data = emptyDataset();
  const feeds: SnipeItPullFeedSummary[] = [];

  const pullAllPages = async (
    feed: SnipeItFeedName,
    target: { path: string; query?: Record<string, string> },
  ): Promise<{ records: unknown[]; pages: number }> => {
    const records: unknown[] = [];
    let offset = 0;
    let pages = 0;

    for (;;) {
      if (++pages > MAX_PAGES_PER_FEED) {
        throw new SnipeItPullError(
          'pagination_limit',
          `Snipe-IT feed "${feed}" exceeded ${MAX_PAGES_PER_FEED} pages; pull stopped.`,
        );
      }

      const url = buildFeedUrl(apiRoot, { feed, path: target.path, query: target.query }, pageSize, offset);
      const response = await fetchPageWithRetry(doFetch, url, headers, feed, maxRetries, retryDelayMs);

      let payload: unknown;
      try {
        payload = await response.json();
      } catch {
        throw new SnipeItPullError('invalid_payload', `Snipe-IT feed "${feed}" returned invalid JSON.`);
      }

      if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
        throw new SnipeItPullError(
          'invalid_payload',
          `Snipe-IT feed "${feed}" returned an unexpected response shape (expected { total, rows }).`,
        );
      }

      const envelope = payload as { total?: unknown; rows?: unknown; status?: unknown };
      if (envelope.status === 'error') {
        throw new SnipeItPullError('http_error', `Snipe-IT feed "${feed}" returned an error payload.`);
      }
      if (!Array.isArray(envelope.rows)) {
        throw new SnipeItPullError('invalid_payload', `Snipe-IT feed "${feed}" did not return a "rows" array.`);
      }

      const page = envelope.rows;
      records.push(...page);

      const declaredTotal = typeof envelope.total === 'number' && Number.isFinite(envelope.total)
        ? envelope.total
        : null;

      if (page.length === 0) break;
      if (declaredTotal !== null && records.length >= declaredTotal) break;
      if (declaredTotal === null && page.length < pageSize) break;

      offset += page.length;
    }
    return { records, pages };
  };

  for (const endpoint of FEED_ENDPOINTS) {
    let records: unknown[] = [];
    let pages = 0;

    if (endpoint.parent) {
      const { feed: parentFeed, segment, stampKey } = endpoint.parent;
      for (const parentRecord of data[parentFeed] as Array<{ id?: unknown }>) {
        const parentId = safePathId(parentRecord?.id);
        if (!parentId) continue;
        const child = await pullAllPages(endpoint.feed, { path: `${endpoint.path}/${parentId}/${segment}` });
        pages += child.pages;
        for (const row of child.records) {
          records.push(
            row && typeof row === 'object' && !Array.isArray(row)
              ? { ...(row as Record<string, unknown>), [stampKey]: parentRecord.id }
              : row,
          );
        }
      }
    } else {
      const result = await pullAllPages(endpoint.feed, endpoint);
      records = result.records;
      pages = result.pages;
    }

    // Product keys are credentials: they never reach memory beyond this point,
    // the JSON files written to disk, the AMP package, logs or diagnostics.
    if (endpoint.feed === 'licenses') records = records.map(withholdLicenseProductKey);

    (data[endpoint.feed] as unknown[]) = records;

    const file = `${endpoint.feed}.json`;
    if (options.outDir) {
      await writeFile(
        join(options.outDir, file),
        `${JSON.stringify({ total: records.length, rows: records }, null, 2)}\n`,
        'utf8',
      );
    }

    log(`${endpoint.feed}: ${records.length} record(s) over ${pages} page(s) -> ${file}`);
    feeds.push({ feed: endpoint.feed, file, records: records.length, pages });
  }

  return {
    ...(options.outDir ? { outDir: options.outDir } : {}),
    feeds,
    data,
  };
}

async function fetchPageWithRetry(
  doFetch: typeof fetch,
  url: string,
  headers: Record<string, string>,
  feed: SnipeItFeedName,
  maxRetries: number,
  retryDelayMs: number,
): Promise<Response> {
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    let response: Response;
    try {
      // GET only; redirect: 'error' ensures Authorization header is never forwarded.
      response = await doFetch(url, { method: 'GET', headers, redirect: 'error' });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (/redirect/i.test(message)) {
        throw new SnipeItPullError(
          'redirect_refused',
          `Snipe-IT feed "${feed}" attempted a redirect, which is refused to protect credentials. Use the canonical Snipe-IT base URL.`,
          undefined,
          { cause: error },
        );
      }
      throw new SnipeItPullError(
        'http_error',
        `Network error while fetching Snipe-IT feed "${feed}".`,
        undefined,
        { cause: error },
      );
    }

    if (response.status >= 300 && response.status < 400) {
      throw new SnipeItPullError(
        'redirect_refused',
        `Snipe-IT feed "${feed}" returned redirect HTTP ${response.status}, which is refused to protect credentials. Use the canonical Snipe-IT base URL.`,
        response.status,
      );
    }

    if (response.status === 401 || response.status === 403) {
      throw new SnipeItPullError(
        'auth_failed',
        `Snipe-IT authentication failed (${response.status}) for feed "${feed}". Verify the API token and its read permissions.`,
        response.status,
      );
    }

    if (response.status === 429) {
      if (attempt < maxRetries) {
        const retryAfterHeader = response.headers?.get?.('retry-after');
        const retryAfterSec = retryAfterHeader ? Number(retryAfterHeader) : NaN;
        const delayMs = Number.isFinite(retryAfterSec) && retryAfterSec > 0
          ? Math.min(retryAfterSec * 1000, 30_000)
          : retryDelayMs * Math.pow(2, attempt);
        if (delayMs > 0) {
          await sleep(delayMs);
        }
        continue;
      }
      throw new SnipeItPullError(
        'rate_limited',
        `Snipe-IT rate-limited requests (429) for feed "${feed}" after ${maxRetries + 1} attempts.`,
        429,
      );
    }

    if (!response.ok) {
      throw new SnipeItPullError(
        'http_error',
        `Snipe-IT returned HTTP ${response.status} for feed "${feed}".`,
        response.status,
      );
    }

    return response;
  }

  throw new SnipeItPullError('rate_limited', `Snipe-IT rate-limited requests for feed "${feed}".`, 429);
}

export { SNIPEIT_PULL_FEEDS };
