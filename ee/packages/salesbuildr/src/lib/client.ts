/**
 * Salesbuildr public API client.
 *
 * Auth is the tenant's own key in an `api-key` header; the optional
 * `integration-key` header is never sent. Requests leave through the outbound
 * transport the migration pulls use (HTTPS only, public addresses only, the
 * connection pinned to the address that was checked), except when the
 * deployment points `SALESBUILDR_API_BASE_URL` at the emulator.
 *
 * The client paces itself from `X-RateLimit-Remaining`/`-Reset` (500 requests
 * per tenant per rolling 10 minutes) and waits out `Retry-After`, but only as
 * long as the caller's deadline allows; past it, it throws a retryable
 * `rate_limited` error so a sync run can stop and resume on its next run.
 */
import { resolvePullTarget, pullOutboundRequest } from '@alga-psa/migration-sources/transport';
import { UnsafeUrlError } from '@alga-psa/core/net/safeFetch';
import { SalesbuildrError, UNLINKED_PREFIX, type SalesbuildrEntity, type SalesbuildrErrorCode } from './contracts';

export interface TransportRequest {
  method: 'GET' | 'PUT' | 'POST';
  url: string;
  headers: Record<string, string>;
  body?: string;
  signal?: AbortSignal;
}

export interface TransportResponse {
  status: number;
  headers: Record<string, string>;
  text: string;
}

export type SalesbuildrTransport = (request: TransportRequest) => Promise<TransportResponse>;

const MAX_RESPONSE_BYTES = 20 * 1024 * 1024;
const USER_AGENT = 'AlgaPSA-Salesbuildr/1.0';

function flattenHeaders(headers: Record<string, unknown> | Headers): Record<string, string> {
  const out: Record<string, string> = {};
  if (typeof (headers as Headers).forEach === 'function' && !(headers as Record<string, unknown>)['content-type']) {
    (headers as Headers).forEach((value, key) => { out[key.toLowerCase()] = value; });
    return out;
  }
  for (const [key, value] of Object.entries(headers as Record<string, unknown>)) {
    if (value === undefined) continue;
    out[key.toLowerCase()] = Array.isArray(value) ? String(value[0]) : String(value);
  }
  return out;
}

/** Address-checked HTTPS transport for real Salesbuildr tenants. */
export const pinnedTransport: SalesbuildrTransport = async ({ method, url, headers, body, signal }) => {
  const target = await resolvePullTarget(url);
  const response = await pullOutboundRequest({ ...target, method, headers, body, signal: signal ?? new AbortController().signal });
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of response.body) {
    total += chunk.byteLength;
    if (total > MAX_RESPONSE_BYTES) {
      response.destroy?.();
      throw new SalesbuildrError('bad_response', 'Salesbuildr sent a response larger than AlgaPSA accepts.');
    }
    chunks.push(Buffer.from(chunk));
  }
  return { status: response.status, headers: flattenHeaders(response.headers as Record<string, unknown>), text: Buffer.concat(chunks).toString('utf8') };
};

/** Plain transport for the deployment override (emulator); redirects are never followed. */
export const overrideTransport: SalesbuildrTransport = async ({ method, url, headers, body, signal }) => {
  const response = await fetch(url, { method, headers, body, signal, redirect: 'manual' });
  return { status: response.status, headers: flattenHeaders(response.headers), text: await response.text() };
};

export interface SalesbuildrClientOptions {
  base: string;
  apiKey: string;
  transport: SalesbuildrTransport;
  /** Epoch ms after which the client stops waiting and throws `rate_limited`. */
  deadline?: number;
  signal?: AbortSignal;
  /** Requests kept free for admin actions while a run paces itself. */
  reserve?: number;
  timeoutMs?: number;
  now?: () => number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

export interface ListQuery {
  query?: string;
  filters?: string;
  sort?: string;
}

export interface SalesbuildrCompany {
  id: string;
  name?: string;
  externalIdentifier?: string | null;
  externalIdentifiers?: Record<string, unknown> | null;
  deliveryAddresses?: Array<Record<string, unknown>> | null;
  [key: string]: unknown;
}

export interface SalesbuildrContact {
  id: string;
  email?: string | null;
  firstName?: string | null;
  lastName?: string | null;
  companyId?: string | null;
  externalIdentifier?: string | null;
  deleted?: string | null;
  [key: string]: unknown;
}

export interface SalesbuildrProduct {
  id: string;
  name?: string;
  mpn?: string | null;
  internalProductId?: string | null;
  externalIdentifier?: string | null;
  listed?: boolean;
  [key: string]: unknown;
}

export interface SalesbuildrCategory {
  id: string;
  name: string;
  parentCategoryId?: string | null;
  deletedAt?: string | null;
  listed?: boolean;
}

export interface SalesbuildrOpportunityDto {
  id: string;
  externalIdentifier?: string | null;
  name?: string | null;
  companyId?: string | null;
  contactId?: string | null;
  statusId?: string | null;
  pipelineStageId?: string | null;
  pipelineStage?: { id?: string; name?: string | null } | null;
  useQuoteTotals?: boolean | null;
  currency?: string | null;
  onetimeRevenue?: number | null;
  monthlyRevenue?: number | null;
  expectedCloseDate?: string | null;
  updatedAt?: string | null;
  deletedAt?: string | null;
  closedAt?: string | null;
  lostDate?: string | null;
  lossReason?: { id?: string; name?: string | null; displayValue?: string | null } | null;
  lossReasonDetails?: string | null;
  [key: string]: unknown;
}

export interface SalesbuildrQuoteDto {
  id: string;
  status?: string | null;
  number?: string | null;
  title?: string | null;
  approvedAt?: string | null;
  deletedAt?: string | null;
  [key: string]: unknown;
}

export interface SalesbuildrInventory {
  costPrice: number;
  quantity: number;
  locationId?: string;
}

const defaultSleep = (ms: number, signal?: AbortSignal) => new Promise<void>((resolve, reject) => {
  if (signal?.aborted) return reject(new SalesbuildrError('cancelled', 'The request was cancelled.'));
  const timer = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve(); }, ms);
  const onAbort = () => { clearTimeout(timer); reject(new SalesbuildrError('cancelled', 'The request was cancelled.')); };
  signal?.addEventListener('abort', onAbort, { once: true });
});

/** A short message safe to store and show: no key, no control characters, bounded. */
export function safeVendorMessage(text: string, secret?: string): string {
  let message = '';
  try {
    const json = JSON.parse(text) as { message?: unknown; error?: unknown };
    const raw = Array.isArray(json.message) ? json.message.join('; ') : json.message ?? json.error;
    if (typeof raw === 'string') message = raw;
  } catch {
    message = '';
  }
  if (secret) message = message.split(secret).join('***');
  return message.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, 240);
}

function codeForStatus(status: number): SalesbuildrErrorCode {
  if (status === 401) return 'unauthorized';
  if (status === 403) return 'forbidden';
  if (status === 404) return 'not_found';
  if (status === 409) return 'conflict';
  if (status === 429) return 'rate_limited';
  if (status >= 500) return 'unavailable';
  return 'rejected';
}

/** `X-RateLimit-Reset` may be epoch seconds, epoch ms or seconds from now; all three are read. */
export function parseResetAt(value: string | undefined, now: number): number | null {
  if (!value) return null;
  const number = Number(value);
  if (!Number.isFinite(number) || number < 0) {
    const date = Date.parse(value);
    return Number.isFinite(date) ? date : null;
  }
  if (number > 1e12) return number;
  if (number > 1e9) return number * 1000;
  return now + number * 1000;
}

export function parseRetryAfter(value: string | undefined, now: number): number | null {
  if (!value) return null;
  const seconds = Number(value);
  if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1000;
  const date = Date.parse(value);
  return Number.isFinite(date) ? Math.max(0, date - now) : null;
}

export class SalesbuildrClient {
  private readonly base: string;
  private readonly apiKey: string;
  private readonly transport: SalesbuildrTransport;
  private readonly reserve: number;
  private readonly timeoutMs: number;
  private readonly now: () => number;
  private readonly sleepFn: (ms: number, signal?: AbortSignal) => Promise<void>;
  deadline?: number;
  signal?: AbortSignal;
  /** Last rate-limit state Salesbuildr reported. */
  rate: { limit: number | null; remaining: number | null; resetAt: number | null } = { limit: null, remaining: null, resetAt: null };
  requestCount = 0;

  constructor(options: SalesbuildrClientOptions) {
    this.base = options.base.replace(/\/+$/, '');
    this.apiKey = options.apiKey;
    this.transport = options.transport;
    this.deadline = options.deadline;
    this.signal = options.signal;
    this.reserve = options.reserve ?? 25;
    this.timeoutMs = options.timeoutMs ?? 30_000;
    this.now = options.now ?? Date.now;
    this.sleepFn = options.sleep ?? defaultSleep;
  }

  private async wait(ms: number): Promise<void> {
    if (ms <= 0) return;
    if (this.deadline !== undefined && this.now() + ms > this.deadline) {
      throw new SalesbuildrError('rate_limited', 'Salesbuildr asked AlgaPSA to wait longer than this run may take.', {
        retryable: true, retryAfterMs: ms,
      });
    }
    await this.sleepFn(ms, this.signal);
  }

  /** Spread the requests left in the window so a long run never hits 429. */
  private async pace(): Promise<void> {
    const { remaining, resetAt } = this.rate;
    if (remaining === null || resetAt === null) return;
    const untilReset = Math.max(0, resetAt - this.now());
    if (untilReset === 0) return;
    if (remaining <= this.reserve) {
      await this.wait(untilReset + 250);
      this.rate.remaining = null;
      return;
    }
    if (remaining < 100) await this.wait(Math.floor(untilReset / (remaining - this.reserve)));
  }

  private recordRate(headers: Record<string, string>): void {
    const remaining = Number(headers['x-ratelimit-remaining']);
    const limit = Number(headers['x-ratelimit-limit']);
    if (Number.isFinite(remaining)) this.rate.remaining = remaining;
    if (Number.isFinite(limit)) this.rate.limit = limit;
    const resetAt = parseResetAt(headers['x-ratelimit-reset'], this.now());
    if (resetAt !== null) this.rate.resetAt = resetAt;
  }

  async request<T = unknown>(
    method: 'GET' | 'PUT' | 'POST',
    path: string,
    options: { query?: Record<string, string | number | undefined>; body?: unknown } = {},
  ): Promise<T> {
    const url = new URL(`${this.base}${path}`);
    for (const [key, value] of Object.entries(options.query ?? {})) {
      if (value !== undefined && value !== '') url.searchParams.set(key, String(value));
    }
    const idempotent = method !== 'POST';
    let rateRetries = 0;
    let failureRetries = 0;
    for (;;) {
      if (this.signal?.aborted) throw new SalesbuildrError('cancelled', 'The request was cancelled.');
      await this.pace();
      const controller = new AbortController();
      const abort = () => controller.abort();
      this.signal?.addEventListener('abort', abort, { once: true });
      const timer = setTimeout(abort, this.timeoutMs);
      let response: TransportResponse;
      try {
        this.requestCount += 1;
        response = await this.transport({
          method,
          url: url.toString(),
          headers: {
            accept: 'application/json',
            'api-key': this.apiKey,
            'user-agent': USER_AGENT,
            ...(options.body !== undefined ? { 'content-type': 'application/json' } : {}),
          },
          body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
          signal: controller.signal,
        });
      } catch (error) {
        if (this.signal?.aborted) throw new SalesbuildrError('cancelled', 'The request was cancelled.');
        if (error instanceof SalesbuildrError) throw error;
        if (error instanceof UnsafeUrlError) {
          throw new SalesbuildrError('address_refused', 'The Salesbuildr address does not resolve to a public internet address.');
        }
        if (idempotent && failureRetries < 2) {
          failureRetries += 1;
          await this.wait(1000 * 3 ** (failureRetries - 1));
          continue;
        }
        throw new SalesbuildrError('unavailable', 'Salesbuildr could not be reached.', { retryable: true, ambiguous: !idempotent });
      } finally {
        clearTimeout(timer);
        this.signal?.removeEventListener('abort', abort);
      }

      this.recordRate(response.headers);
      const { status } = response;
      if (status === 429) {
        const waitMs = parseRetryAfter(response.headers['retry-after'], this.now()) ?? 60_000;
        if (rateRetries < 3) {
          rateRetries += 1;
          this.rate.remaining = null;
          await this.wait(waitMs + 250);
          continue;
        }
        throw new SalesbuildrError('rate_limited', 'Salesbuildr is limiting requests.', { status, retryable: true, retryAfterMs: waitMs });
      }
      if (status >= 500 && idempotent && failureRetries < 2) {
        failureRetries += 1;
        await this.wait(1000 * 3 ** (failureRetries - 1));
        continue;
      }
      if (status >= 300 && status < 400) {
        throw new SalesbuildrError('bad_response', 'Salesbuildr answered with a redirect, which AlgaPSA does not follow.', { status });
      }
      if (status < 200 || status >= 300) {
        const detail = safeVendorMessage(response.text, this.apiKey);
        throw new SalesbuildrError(codeForStatus(status), detail || `Salesbuildr returned ${status}.`, {
          status, retryable: status >= 500, ambiguous: status >= 500 && !idempotent, vendorDetail: detail || undefined,
        });
      }
      if (!response.text.trim()) return null as T;
      try {
        return JSON.parse(response.text) as T;
      } catch {
        throw new SalesbuildrError('bad_response', 'Salesbuildr sent a response AlgaPSA could not read.', { status });
      }
    }
  }

  /**
   * Every item of a list endpoint. Moves forward by the number of items
   * received, so a server that serves short pages is still read in full; stops
   * on an empty page or once `total` is reached, and refuses a walk that ends
   * short of a `total` it was told.
   */
  async listAll<T extends { id: string }>(path: string, query: ListQuery = {}, pageSize = 100): Promise<T[]> {
    const seen = new Map<string, T>();
    let from = 0;
    let total: number | null = null;
    for (let page = 0; page < 2000; page += 1) {
      const body = await this.request<unknown>('GET', path, { query: { ...query, size: pageSize, from } });
      const items = Array.isArray(body)
        ? body
        : Array.isArray((body as { results?: unknown })?.results)
          ? (body as { results: unknown[] }).results
          : null;
      if (!items) throw new SalesbuildrError('bad_response', 'Salesbuildr sent a list AlgaPSA could not read.');
      const reported = (body as { total?: unknown })?.total;
      if (typeof reported === 'number' && Number.isFinite(reported)) total = reported;
      const known = seen.size;
      for (const item of items as T[]) {
        if (item && typeof item.id === 'string' && !seen.has(item.id)) seen.set(item.id, item);
      }
      from += items.length;
      // Without a total, a page with nothing new means the end, or an ignored `from`.
      if (items.length === 0 || (total !== null ? from >= total : seen.size === known)) break;
    }
    if (total !== null && seen.size < total) {
      throw new SalesbuildrError('bad_response', 'The Salesbuildr list changed while it was being read; it will be read again on the next run.', { retryable: true });
    }
    return [...seen.values()];
  }

  private id(value: string): string {
    if (!value || value.startsWith(UNLINKED_PREFIX)) {
      throw new SalesbuildrError('not_found', 'This record has no Salesbuildr id yet.');
    }
    return encodeURIComponent(value);
  }

  listCompanies(query?: ListQuery) { return this.listAll<SalesbuildrCompany>('/company', query); }
  getCompany(id: string) { return this.request<SalesbuildrCompany>('GET', `/company/${this.id(id)}`); }
  updateCompany(id: string, body: unknown) { return this.request<SalesbuildrCompany>('PUT', `/company/${this.id(id)}`, { body }); }
  upsertCompanyByExt(ext: string, body: unknown) { return this.request<SalesbuildrCompany>('PUT', `/company/ext/${encodeURIComponent(ext)}`, { body }); }

  listContacts(query?: ListQuery) { return this.listAll<SalesbuildrContact>('/contact', query); }
  getContact(id: string) { return this.request<SalesbuildrContact>('GET', `/contact/${this.id(id)}`); }
  getContactByExt(ext: string) { return this.request<SalesbuildrContact>('GET', `/contact/ext/${encodeURIComponent(ext)}`); }
  updateContact(id: string, body: unknown) { return this.request<SalesbuildrContact | null>('PUT', `/contact/${this.id(id)}`, { body }); }
  upsertContactByExt(ext: string, body: unknown) { return this.request<SalesbuildrContact | null>('PUT', `/contact/ext/${encodeURIComponent(ext)}`, { body }); }

  listProducts(query?: ListQuery) { return this.listAll<SalesbuildrProduct>('/product', query); }
  updateProduct(id: string, body: unknown) { return this.request<SalesbuildrProduct>('PUT', `/product/${this.id(id)}`, { body }); }
  upsertProductByExt(ext: string, body: unknown) { return this.request<SalesbuildrProduct>('PUT', `/product/ext/${encodeURIComponent(ext)}`, { body }); }
  batchCreateProducts(products: unknown[]) {
    return this.request<{ products?: Array<{ id: string; externalIdentifier?: string | null }> }>('POST', '/product/batch', { body: { products } });
  }
  replaceInventory(productId: string, inventories: SalesbuildrInventory[]) {
    return this.request<unknown>('PUT', `/product/${this.id(productId)}/inventory`, { body: { inventories } });
  }

  /** One page, newest change first. */
  async listOpportunityPage(from: number, size = 100): Promise<SalesbuildrOpportunityDto[]> {
    const body = await this.request<any>('GET', '/opportunity', { query: { sort: '-updatedDate', size, from } });
    const rows = Array.isArray(body) ? body : body?.results;
    if (!Array.isArray(rows)) throw new SalesbuildrError('bad_response', 'Salesbuildr sent a list AlgaPSA could not read.');
    return rows.filter((row) => typeof row?.id === 'string');
  }
  listOpportunities(query?: ListQuery) { return this.listAll<SalesbuildrOpportunityDto>('/opportunity', query); }
  getOpportunity(id: string) { return this.request<SalesbuildrOpportunityDto>('GET', `/opportunity/${this.id(id)}`); }
  updateOpportunity(id: string, body: unknown) { return this.request<unknown>('PUT', `/opportunity/${this.id(id)}`, { body }); }
  upsertOpportunityByExt(ext: string, body: unknown) {
    return this.request<SalesbuildrOpportunityDto | null>('PUT', `/opportunity/ext/${encodeURIComponent(ext)}`, { body });
  }
  getOpportunityByExt(ext: string) { return this.request<SalesbuildrOpportunityDto>('GET', `/opportunity/ext/${encodeURIComponent(ext)}`); }
  /** Win and lose exist by external identifier only. */
  closeOpportunityByExt(ext: string, outcome: 'won' | 'lost') {
    return this.request<unknown>('POST', `/opportunity/ext/${encodeURIComponent(ext)}/${outcome === 'won' ? 'win' : 'lose'}`);
  }

  /** Quotes approved within the range, both ends included, without their lines. */
  listApprovedQuotes(from: Date, to: Date) {
    return this.listAll<SalesbuildrQuoteDto>('/quote/approved', { filters: `approvedAt:${from.toISOString()}|${to.toISOString()}` });
  }
  getQuote(id: string) { return this.request<SalesbuildrQuoteDto>('GET', `/quote/${this.id(id)}`); }
  /** Shown on the quote in Salesbuildr. Not counted against the rate limit. */
  reportQuoteState(id: string, body: { state: 'ok' | 'error'; error?: string; externalIdentifier?: string }) {
    return this.request<unknown>('PUT', `/sync-state/quote/${this.id(id)}`, { body });
  }

  /** First page of a search, reduced to what a picker shows. */
  async search(entity: SalesbuildrEntity, query: string): Promise<Array<{ id: string; name: string; detail: string | null }>> {
    const path = { client: '/company', contact: '/contact', service: '/product', opportunity: '/opportunity' }[entity];
    const body = await this.request<any>('GET', path, { query: { query, size: 20, from: 0 } });
    const rows: any[] = Array.isArray(body) ? body : Array.isArray(body?.results) ? body.results : [];
    return rows.filter((row) => typeof row?.id === 'string').slice(0, 20).map((row) => ({
      id: row.id,
      name: entity === 'contact' ? [row.firstName, row.lastName].filter(Boolean).join(' ') || row.email || row.id : row.name ?? row.id,
      detail: (entity === 'contact' ? row.email : entity === 'service' ? row.mpn : null) ?? null,
    }));
  }

  listCategories() { return this.request<SalesbuildrCategory[]>('GET', '/category'); }
}
