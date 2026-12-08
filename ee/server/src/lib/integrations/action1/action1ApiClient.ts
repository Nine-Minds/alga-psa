import axios, { type AxiosInstance, type AxiosRequestConfig } from 'axios';
import { z } from 'zod';
import {
  ACTION1_API_PATH, ACTION1_REGION_ORIGINS, ACTION1_REQUESTS_PER_MINUTE_DEFAULT, ACTION1_REQUESTS_PER_MINUTE_MAX,
  ACTION1_REQUESTS_PER_MINUTE_MIN, Action1Error, action1BaseUrlOverride, action1EndpointSchema, action1Id,
  action1OrganizationSchema, action1PageSchema, action1RemoteSessionSchema, action1SoftwareRowSchema,
  validateAction1ClientId, validateAction1ClientSecret, type Action1Endpoint, type Action1Organization,
  type Action1RemoteSession, type Action1Region, type Action1SoftwareRow,
} from './contracts';

/** Interactive work (a connection test, a remote session, one asset refresh)
 * is scheduled ahead of a queued background sync but still counts against the
 * per-minute ceiling. */
export type Action1RequestPriority = 'interactive' | 'background';

const PAGE_LIMIT = 100;
const MAX_PAGES = 200;
const RATE_LIMIT_RETRIES = 3;
const MAX_RETRY_AFTER_SECONDS = 60;
/** Refresh this long before expiry so an in-flight request cannot outlive its token. */
const TOKEN_REFRESH_MARGIN_MS = 60_000;

const tokenSchema = z.object({
  access_token: z.string().trim().min(1).max(8192),
  expires_in: z.coerce.number().int().min(1).max(86_400).optional(),
});

/**
 * Never a free-form host: the region enum is the only source of an origin a
 * tenant can influence. ACTION1_API_BASE_URL, when the deployment sets it,
 * replaces the origin outright — it comes from the server environment, so no
 * stored or typed value reaches this decision.
 */
export function normalizeAction1Origin(value: string | null | undefined): string {
  const override = action1BaseUrlOverride();
  if (override) return override;
  const candidate = value?.trim();
  const known = Object.values(ACTION1_REGION_ORIGINS).find(origin => origin === candidate);
  if (!known) throw new Action1Error('Select an Action1 region before connecting.');
  return known;
}

/**
 * Keeps outgoing requests under Action1's recommended ceiling of 30 per minute
 * per enterprise. Slots are handed out one interval apart; interactive callers
 * jump the queue of whatever has not been dispatched yet.
 */
export class Action1Throttle {
  private readonly intervalMs: number;
  private readonly waiting: Array<{ interactive: boolean; release: () => void }> = [];
  private nextSlot = 0;
  private draining = false;

  constructor(requestsPerMinute: number) {
    const clamped = Math.min(ACTION1_REQUESTS_PER_MINUTE_MAX,
      Math.max(ACTION1_REQUESTS_PER_MINUTE_MIN, Math.round(Number.isFinite(requestsPerMinute) ? requestsPerMinute : ACTION1_REQUESTS_PER_MINUTE_DEFAULT)));
    this.intervalMs = Math.ceil(60_000 / clamped);
  }

  get requestsPerMinute(): number {
    return Math.round(60_000 / this.intervalMs);
  }

  acquire(priority: Action1RequestPriority): Promise<void> {
    return new Promise<void>(release => {
      const entry = { interactive: priority === 'interactive', release: () => release() };
      const at = entry.interactive ? this.waiting.findIndex(item => !item.interactive) : -1;
      if (at === -1) this.waiting.push(entry);
      else this.waiting.splice(at, 0, entry);
      this.drain();
    });
  }

  private drain(): void {
    if (this.draining) return;
    this.draining = true;
    const step = () => {
      const next = this.waiting.shift();
      if (!next) { this.draining = false; return; }
      setTimeout(() => {
        this.nextSlot = Math.max(Date.now(), this.nextSlot) + this.intervalMs;
        next.release();
        step();
      }, Math.max(0, this.nextSlot - Date.now()));
    };
    step();
  }
}

/**
 * Read-only Action1 v3 adapter: bearer token from the documented client
 * credentials grant, a shared throttle, documented 429 handling and validated
 * offset paging. Nothing about a request or its response reaches a thrown
 * error, so no credential, token or customer payload can surface in the UI or
 * the logs.
 */
export class Action1ApiClient {
  private readonly http: AxiosInstance;
  private readonly origin: string;
  private readonly clientId: string;
  private readonly clientSecret: string;
  private readonly throttle: Action1Throttle;
  private token: { value: string; expiresAt: number } | null = null;
  private pendingToken: Promise<string> | null = null;

  constructor(input: { region: Action1Region | string; clientId: string; clientSecret: string; requestsPerMinute?: number }) {
    this.clientId = validateAction1ClientId(input.clientId);
    this.clientSecret = validateAction1ClientSecret(input.clientSecret);
    this.origin = normalizeAction1Origin(
      Object.prototype.hasOwnProperty.call(ACTION1_REGION_ORIGINS, String(input.region))
        ? ACTION1_REGION_ORIGINS[input.region as Action1Region]
        : input.region,
    );
    this.throttle = new Action1Throttle(input.requestsPerMinute ?? ACTION1_REQUESTS_PER_MINUTE_DEFAULT);
    this.http = axios.create({
      baseURL: `${this.origin}${ACTION1_API_PATH}`,
      headers: { Accept: 'application/json', 'User-Agent': 'AlgaPSA/1.0' },
      // Redirects off: a cross-region redirect must never carry the token.
      timeout: 30_000, maxRedirects: 0, maxContentLength: 20 * 1024 * 1024, maxBodyLength: 1024 * 1024,
      validateStatus: status => status >= 200 && status < 300,
    });
  }

  get regionOrigin(): string {
    return this.origin;
  }

  get requestsPerMinute(): number {
    return this.throttle.requestsPerMinute;
  }

  async listOrganizations(options: { limit?: number; priority?: Action1RequestPriority } = {}): Promise<Action1Organization[]> {
    if (options.limit !== undefined) {
      const page = await this.readPage('/organizations', { from: 0, limit: Math.max(1, Math.min(PAGE_LIMIT, options.limit)) }, options.priority);
      return this.parseItems(page.items, action1OrganizationSchema, 'organization list');
    }
    return this.walk('/organizations', action1OrganizationSchema, {}, options.priority);
  }

  /** `orgId` may be `all`, which is the single walk the scheduled sync prefers. */
  async listEndpoints(orgId: string, options: { includePatchCounts?: boolean; priority?: Action1RequestPriority } = {}): Promise<Action1Endpoint[]> {
    return this.walk(`/endpoints/managed/${this.segment(orgId, true)}`, action1EndpointSchema,
      options.includePatchCounts ? { fields: '*' } : {}, options.priority);
  }

  async getEndpoint(orgId: string, endpointId: string, options: { includePatchCounts?: boolean; priority?: Action1RequestPriority } = {}): Promise<Action1Endpoint> {
    const body = await this.read(`/endpoints/managed/${this.segment(orgId)}/${this.segment(endpointId)}`,
      options.includePatchCounts ? { fields: '*' } : {}, options.priority ?? 'interactive');
    const parsed = action1EndpointSchema.safeParse(body);
    if (!parsed.success) throw new Action1Error('Action1 returned an endpoint Alga could not read.');
    return parsed.data;
  }

  async getInstalledSoftware(orgId: string, endpointId: string, priority: Action1RequestPriority = 'background'): Promise<Action1SoftwareRow[]> {
    const rows = await this.walk(`/installed-software/${this.segment(orgId)}/data/${this.segment(endpointId)}`,
      action1SoftwareRowSchema, {}, priority, { requireId: false });
    return rows;
  }

  async startRemoteSession(orgId: string, endpointId: string): Promise<Action1RemoteSession> {
    return this.readRemoteSession(`/endpoints/managed/${this.segment(orgId)}/${this.segment(endpointId)}/remote-sessions`, 'post');
  }

  async getRemoteSession(orgId: string, endpointId: string, sessionId: string): Promise<Action1RemoteSession> {
    return this.readRemoteSession(
      `/endpoints/managed/${this.segment(orgId)}/${this.segment(endpointId)}/remote-sessions/${this.segment(sessionId)}`, 'get');
  }

  private async readRemoteSession(url: string, method: 'get' | 'post'): Promise<Action1RemoteSession> {
    const body = await this.request({ method, url, data: method === 'post' ? { connection_type: 'assistance' } : undefined }, 'interactive');
    const parsed = action1RemoteSessionSchema.safeParse(body);
    if (!parsed.success) throw new Action1Error('Action1 returned a remote session Alga could not read.');
    return parsed.data;
  }

  /** Path segments come from stored mappings and listings; keep them opaque. */
  private segment(value: string, allowAll = false): string {
    const parsed = action1Id.safeParse(value);
    if (!parsed.success || !/^[A-Za-z0-9_.:-]+$/.test(parsed.data) || (!allowAll && parsed.data === 'all')) {
      throw new Action1Error('Action1 returned an identifier Alga could not use.');
    }
    return encodeURIComponent(parsed.data);
  }

  private async read(url: string, params: Record<string, unknown>, priority: Action1RequestPriority): Promise<unknown> {
    return this.request({ method: 'get', url, params }, priority);
  }

  private async readPage(url: string, params: Record<string, unknown>, priority: Action1RequestPriority = 'background') {
    const parsed = action1PageSchema.safeParse(await this.read(url, params, priority));
    if (!parsed.success) throw new Action1Error('Action1 returned a page Alga could not read. Nothing was imported.');
    return parsed.data;
  }

  /**
   * Walks from/limit pages and refuses a walk it cannot prove complete: a
   * moving `total_items`, a repeated id or a page that fails to parse all
   * reject rather than returning a partial listing a caller might write.
   *
   * The maximum `limit` Action1 honours is undocumented, so a page may be
   * shorter than the one asked for. `from` therefore advances by the number of
   * items that actually arrived — advancing by the requested limit would
   * re-read the same window on a server that serves fewer, failing a listing
   * with `total_items` on every run and silently truncating one without it. A
   * walk ends on an empty page, a missing `next_page`, or `total_items`
   * reached.
   */
  private async walk<S extends z.ZodTypeAny>(
    url: string, schema: S, params: Record<string, unknown>,
    priority: Action1RequestPriority = 'background', options: { requireId?: boolean } = {},
  ): Promise<z.infer<S>[]> {
    const requireId = options.requireId !== false;
    const collected: z.infer<S>[] = [];
    const seen = new Set<string>();
    let total: number | undefined;
    let from = 0;
    for (let page = 0; page < MAX_PAGES; page++) {
      const body = await this.readPage(url, { ...params, from, limit: PAGE_LIMIT }, priority);
      if (total === undefined) total = body.total_items;
      else if (body.total_items !== undefined && body.total_items !== total) {
        throw new Action1Error('Action1 changed its item count while Alga was reading a page. Nothing was imported.');
      }
      for (const item of this.parseItems(body.items, schema, 'listing')) {
        if (requireId) {
          const id = String((item as { id?: unknown }).id ?? '');
          if (seen.has(id)) throw new Action1Error('Action1 repeated an item while paging. Nothing was imported.');
          seen.add(id);
        }
        collected.push(item);
      }
      from += body.items.length;
      const done = body.items.length === 0 || !body.next_page?.trim()
        || (total !== undefined && collected.length >= total);
      if (done) {
        if (total !== undefined && collected.length !== total) {
          throw new Action1Error('Action1 returned an incomplete listing. Nothing was imported.');
        }
        return collected;
      }
    }
    throw new Action1Error('Action1 paging exceeded the supported limit. Nothing was imported.');
  }

  private parseItems<S extends z.ZodTypeAny>(items: unknown[], schema: S, what: string): z.infer<S>[] {
    const parsed = z.array(schema).safeParse(items);
    if (!parsed.success) throw new Action1Error(`Action1 returned an ${what} Alga could not read. Nothing was imported.`);
    return parsed.data;
  }

  /**
   * One throttled attempt plus the two documented recoveries: a 401 drops only
   * the token that failed and retries once, and a 429 waits for `retry_after`
   * (or backs off) a bounded number of times.
   */
  private async request(config: AxiosRequestConfig, priority: Action1RequestPriority): Promise<unknown> {
    let refreshed = false;
    for (let rateLimited = 0; ; ) {
      const token = await this.accessToken(priority);
      await this.throttle.acquire(priority);
      try {
        const response = await this.http.request({
          ...config, headers: { ...config.headers, Authorization: `Bearer ${token}` },
        });
        return response.data;
      } catch (error) {
        const status = axios.isAxiosError(error) ? error.response?.status : undefined;
        if (status === 401 && !refreshed) {
          refreshed = true;
          this.invalidate(token);
          continue;
        }
        if (status === 429 && rateLimited < RATE_LIMIT_RETRIES) {
          await delay(this.retryAfterMs(error, rateLimited++));
          continue;
        }
        throw toAction1Error(status);
      }
    }
  }

  private retryAfterMs(error: unknown, attempt: number): number {
    const response = axios.isAxiosError(error) ? error.response : undefined;
    const body = response?.data as { details?: { retry_after?: unknown }; retry_after?: unknown } | undefined;
    const candidates = [
      body && typeof body === 'object' ? body.details?.retry_after : undefined,
      body && typeof body === 'object' ? body.retry_after : undefined,
      response?.headers?.['retry-after'],
    ];
    for (const candidate of candidates) {
      const seconds = Number(candidate);
      if (Number.isFinite(seconds) && seconds > 0) return Math.min(MAX_RETRY_AFTER_SECONDS, seconds) * 1000;
    }
    // Action1's documented fallback: back off 2, 4, 8 seconds.
    return 2000 * 2 ** attempt;
  }

  /** Drops the cached token only when it is still the one that failed, so a
   * concurrent refresh is never thrown away. */
  private invalidate(token: string): void {
    if (this.token?.value === token) this.token = null;
  }

  private async accessToken(priority: Action1RequestPriority): Promise<string> {
    const cached = this.token;
    if (cached && cached.expiresAt - TOKEN_REFRESH_MARGIN_MS > Date.now()) return cached.value;
    this.pendingToken ??= this.fetchToken(priority).finally(() => { this.pendingToken = null; });
    return this.pendingToken;
  }

  /**
   * The documented grant is `client_credentials` with the id and secret. The
   * authentication page shows form encoding and the spec declares JSON; the
   * encoding is unverified against a live tenant, so a rejected form body is
   * retried once as JSON instead of failing the connection.
   */
  private async fetchToken(priority: Action1RequestPriority): Promise<string> {
    const attempts: AxiosRequestConfig[] = [
      {
        data: new URLSearchParams({ client_id: this.clientId, client_secret: this.clientSecret }).toString(),
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      },
      {
        data: { client_id: this.clientId, client_secret: this.clientSecret },
        headers: { 'Content-Type': 'application/json' },
      },
    ];
    let lastStatus: number | undefined;
    let rateLimited = 0;
    for (let index = 0; index < attempts.length; index++) {
      const attempt = attempts[index];
      await this.throttle.acquire(priority);
      try {
        const response = await this.http.request({ method: 'post', url: '/oauth2/token', ...attempt });
        const parsed = tokenSchema.safeParse(response.data);
        if (!parsed.success) throw new Action1Error('Action1 returned a token response Alga could not read.');
        // The refresh token is deliberately ignored and never stored; a new
        // token is requested with the secret, as Action1's own clients do.
        this.token = {
          value: parsed.data.access_token,
          expiresAt: Date.now() + (parsed.data.expires_in ?? 3600) * 1000,
        };
        return this.token.value;
      } catch (error) {
        if (error instanceof Action1Error) throw error;
        lastStatus = axios.isAxiosError(error) ? error.response?.status : undefined;
        // The rate limit counts every path, the token grant included, so a 429
        // here must be waited out rather than failing the whole run.
        if (lastStatus === 429 && rateLimited < RATE_LIMIT_RETRIES) {
          await delay(this.retryAfterMs(error, rateLimited++));
          index--;
          continue;
        }
        const encodingRejected = lastStatus === 400 || lastStatus === 415 || lastStatus === 422;
        if (index === attempts.length - 1 || !encodingRejected) break;
      }
    }
    if (lastStatus === 401 || lastStatus === 403) {
      throw new Action1Error('Action1 rejected the client ID or secret. Create a new API credential and save it again.');
    }
    throw toAction1Error(lastStatus);
  }
}

function toAction1Error(status: number | undefined): Action1Error {
  if (status === 401 || status === 403) {
    return new Action1Error('Action1 rejected the request. Check the API credential’s role: it needs view endpoints, view installed software and remote connect.', status);
  }
  if (status === 404) return new Action1Error('Action1 could not find the requested organization or endpoint.', status);
  if (status === 429) return new Action1Error('Action1 rate limited this request. It will be retried on the next run.', status);
  // Never expose request config, credentials, response bodies or redirect targets.
  return new Action1Error('Unable to complete the Action1 request. Check the connection and try again.', status);
}

function delay(ms: number): Promise<void> {
  return new Promise(resolve => { setTimeout(resolve, ms); });
}
