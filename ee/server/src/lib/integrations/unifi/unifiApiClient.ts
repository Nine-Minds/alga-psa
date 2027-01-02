/**
 * UniFi API client covering both connection modes behind one interface.
 *
 * - `site_manager` (default): one Site Manager API key (`X-API-KEY`) against
 *   https://api.ui.com. Consoles come from `GET /v1/hosts`; per-console Network
 *   data (sites, devices) is read through the Cloud Connector proxy so nothing
 *   needs inbound access to the customer's site.
 * - `local`: a Network Integration API key against a controller the MSP can
 *   reach directly (`https://{console}/proxy/network/integration/v1`).
 *
 * ENDPOINT / FIELD ASSUMPTIONS LIVE IN THIS FILE (paths, pagination shapes,
 * field names in `parse*`) AND IN mappers/deviceMapper.ts. They are written
 * against the documented shapes but have NOT been verified against a live key
 * (plan §7.1) — correct them here first when the spike runs.
 *
 * Security: the API key is only ever placed in the `X-API-KEY` request header.
 * Every error message is passed through `redact()` and the key is never logged.
 */

import {
  OutboundRedirectError, parseOutboundUrl, readBoundedFetchText, ResponseTooLargeError,
  UnsafeUrlError, validateOutboundDns, withOutboundResponse, type LookupFn, type OutboundPolicy,
} from '@alga-psa/core/net/safeFetch';
import { normalizeControllerCa } from './credentials/controllerCa';

export const UNIFI_CLOUD_BASE_URL = 'https://api.ui.com';

/**
 * Site Manager origin. `UNIFI_SITE_MANAGER_BASE_URL` points Site Manager mode at a
 * deployment-configured origin and permits HTTP. Private simulators also need
 * UNIFI_SITE_MANAGER_ALLOW_UNSAFE_ADDRESSES=true in development or test.
 * Tenant inputs cannot change either setting.
 */
export function unifiSiteManagerBaseUrl(): string {
  const override = process.env.UNIFI_SITE_MANAGER_BASE_URL?.trim();
  return override ? override.replace(/\/+$/, '') : UNIFI_CLOUD_BASE_URL;
}
/** `hostId` used for every site in local mode (there is exactly one controller). */
export const UNIFI_LOCAL_HOST_ID = 'local';

export type UniFiConnectionMode = 'site_manager' | 'local';
export type UniFiApiErrorKind =
  | 'auth'
  | 'console_forbidden'
  /** One credential of several is unusable (rejected or missing key); other keys keep working. */
  | 'credential_unavailable'
  | 'redirect_blocked'
  | 'rate_limited'
  | 'http'
  | 'network'
  | 'invalid_response'
  | 'config';

export class UniFiApiError extends Error {
  readonly status?: number;
  readonly kind: UniFiApiErrorKind;

  constructor(message: string, kind: UniFiApiErrorKind, status?: number) {
    super(message);
    this.name = 'UniFiApiError';
    this.kind = kind;
    this.status = status;
  }
}

/** No key is stored for any credential that could serve a console, so nothing was sent to UniFi. */
export class UniFiMissingKeyError extends UniFiApiError {
  constructor(message: string, status?: number) {
    super(message, 'config', status);
    this.name = 'UniFiMissingKeyError';
  }
}

export interface UniFiConsole {
  hostId: string;
  name: string;
  type: string | null;
  state: string | null;
}

export interface UniFiSite {
  hostId: string;
  hostName: string;
  siteId: string;
  name: string;
}

export interface UniFiSiteListFailure {
  hostId: string;
  hostName: string;
  message: string;
}

export interface UniFiDevice {
  /** Network application device id (UUID); null only when the API omits it. */
  id: string | null;
  macAddress: string | null;
  ipAddress: string | null;
  name: string | null;
  model: string | null;
  serialNumber: string | null;
  /** Raw state string, e.g. ONLINE / OFFLINE / PENDING_ADOPTION. Mapper classifies it. */
  state: string | null;
  firmwareVersion: string | null;
  firmwareUpdatable: boolean | null;
  features: string[];
  uplinkDeviceId: string | null;
  /** Optional provider timestamps. The mapper validates their format and meaning. */
  stateChangedAt: unknown;
  lastSeenAt?: unknown;
  raw: Record<string, unknown>;
}

export interface UniFiApiClientOptions {
  apiKey: string;
  mode?: UniFiConnectionMode;
  /** Required in local mode; ignored in site_manager mode. */
  localBaseUrl?: string;
  controllerCa?: string;
  lookup?: LookupFn;
  fetchImpl?: typeof fetch;
  maxRetries?: number;
  /** Upper bound for a single Retry-After wait. */
  maxRetryDelaySeconds?: number;
  requestTimeoutMs?: number;
  sleepImpl?: (ms: number) => Promise<void>;
  /** Called (best effort) when the API rejects the key with 401/403. */
  onAuthFailure?: (status: number) => Promise<void> | void;
}

const PAGE_LIMIT = 200;
const SITE_MANAGER_PAGE_SIZE = '100';
/** Hard stop so a misbehaving cursor can never spin forever; hitting it throws. */
const MAX_PAGES = 500;
const MAX_LIST_RECORDS = 10_000;
// A page contains at most 200 records. Also bound the total wire data kept
// through pagination, since a record can carry optional nested metadata.
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const MAX_LIST_BYTES = 32 * 1024 * 1024;
const MAX_ERROR_BYTES = 8 * 1024;
export const UNIFI_HTTPS_REQUIRED = 'Reconnect over HTTPS. Enter the controller HTTPS URL and a new API key.';

function assertListBounds(data: unknown[], pageSize: number, previousCount: number): void {
  if (data.length > pageSize) {
    throw new UniFiApiError('UniFi list exceeded the page or record limit; refusing to return a partial list.', 'invalid_response');
  }
  assertUniFiRecordLimit(previousCount + data.length);
}

export function assertUniFiRecordLimit(count: number): void {
  if (count > MAX_LIST_RECORDS) {
    throw new UniFiApiError('UniFi list exceeded the record limit; refusing to return a partial list.', 'invalid_response');
  }
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function asString(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

/**
 * Validates and normalizes a user-supplied local controller URL. Only the
 * origin is kept (paths and query strings are dropped). Credentials in the URL
 * and cloud-metadata / loopback targets are rejected so the server cannot be
 * pointed at its own host; private LAN ranges stay allowed because that is what
 * a local controller is.
 */
export function normalizeLocalBaseUrl(input: string, allowHttp = false): string {
  try {
    return parseOutboundUrl(input.trim(), { allowLan: true, allowHttp }).origin;
  } catch (error) {
    if (!allowHttp && /^http:/i.test(input.trim())) {
      throw new UniFiApiError(UNIFI_HTTPS_REQUIRED, 'credential_unavailable');
    }
    throw new UniFiApiError(error instanceof UnsafeUrlError ? error.message : 'The controller URL is invalid.', 'config');
  }
}

export class UniFiApiClient {
  readonly mode: UniFiConnectionMode;
  private readonly apiKey: string;
  private readonly localBaseUrl: string | null;
  private readonly fetchImpl?: typeof fetch;
  private readonly policy: OutboundPolicy;
  private readonly siteManagerBaseUrl: string;
  private readonly controllerCa?: string;
  private readonly maxRetries: number;
  private readonly maxRetryDelaySeconds: number;
  private readonly requestTimeoutMs: number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly onAuthFailure?: (status: number) => Promise<void> | void;

  constructor(options: UniFiApiClientOptions) {
    if (!options.apiKey) {
      throw new UniFiApiError('A UniFi API key is required.', 'config');
    }
    this.apiKey = options.apiKey;
    this.mode = options.mode ?? 'site_manager';
    this.siteManagerBaseUrl = unifiSiteManagerBaseUrl();
    const deploymentOverride = this.mode === 'site_manager' && Boolean(process.env.UNIFI_SITE_MANAGER_BASE_URL?.trim());
    const simulatorEnabled = (process.env.NODE_ENV === 'development' || process.env.NODE_ENV === 'test')
      && process.env.UNIFI_SITE_MANAGER_ALLOW_UNSAFE_ADDRESSES === 'true';
    this.policy = {
      allowLan: this.mode === 'local',
      allowHttp: deploymentOverride || Boolean(options.fetchImpl),
      allowUnsafeAddresses: deploymentOverride && simulatorEnabled,
      lookup: options.lookup,
    };
    if (this.mode === 'local') {
      if (!options.localBaseUrl) {
        throw new UniFiApiError('A controller URL is required for local mode.', 'config');
      }
      this.localBaseUrl = normalizeLocalBaseUrl(options.localBaseUrl, Boolean(options.fetchImpl));
      this.controllerCa = normalizeControllerCa(options.controllerCa) ?? undefined;
    } else {
      this.localBaseUrl = null;
    }
    this.fetchImpl = options.fetchImpl;
    this.maxRetries = options.maxRetries ?? 3;
    this.maxRetryDelaySeconds = options.maxRetryDelaySeconds ?? 30;
    this.requestTimeoutMs = options.requestTimeoutMs ?? 30_000;
    this.sleep = options.sleepImpl ?? defaultSleep;
    this.onAuthFailure = options.onAuthFailure;
  }

  private retryDelaySeconds(header: string | null, attempt: number): number {
    if (header) {
      const seconds = Number(header);
      if (Number.isFinite(seconds) && seconds >= 0) return Math.min(seconds, this.maxRetryDelaySeconds);
      const date = Date.parse(header);
      if (!Number.isNaN(date)) {
        return Math.min(Math.max(0, (date - Date.now()) / 1000), this.maxRetryDelaySeconds);
      }
    }
    return Math.min(2 ** attempt, this.maxRetryDelaySeconds);
  }

  private async request(url: URL, budget?: { remaining: number }): Promise<unknown> {
    for (let attempt = 0; ; attempt += 1) {
      let retryDelay: number | undefined;
      try {
        const result = await withOutboundResponse(url.href, {
          ...this.policy,
          ca: this.controllerCa,
          fetchImpl: this.fetchImpl,
          headers: { 'X-API-KEY': this.apiKey, Accept: 'application/json' },
          signal: AbortSignal.timeout(this.requestTimeoutMs),
        }, async (response) => {
          if (response.status === 429) {
            if (attempt < this.maxRetries) {
              retryDelay = this.retryDelaySeconds(response.headers.get('retry-after'), attempt) * 1000;
              return;
            }
            throw new UniFiApiError(
              'UniFi rate limit reached and retries were exhausted. Wait a few minutes and try again, or reduce how often syncs run.',
              'rate_limited', 429
            );
          }
          if (response.status === 403 && url.pathname.startsWith('/v1/connector/')) {
            throw new UniFiApiError(
              'UniFi denied access to this console through the Cloud Connector. The console may be offline or not shared with this API key.',
              'console_forbidden', 403
            );
          }
          if (response.status === 401 || response.status === 403) {
            try {
              await this.onAuthFailure?.(response.status);
            } catch {
              // Marking the integration is best effort.
            }
            throw new UniFiApiError(
              'UniFi rejected the API key. Create a new key and reconnect the integration.',
              'auth', response.status
            );
          }
          if (!response.ok) {
            await readBoundedFetchText(response, MAX_ERROR_BYTES).catch(() => undefined);
            throw new UniFiApiError(`UniFi request failed with status ${response.status}.`, 'http', response.status);
          }
          const text = await readBoundedFetchText(response, Math.min(MAX_RESPONSE_BYTES, budget?.remaining ?? MAX_RESPONSE_BYTES));
          if (budget) budget.remaining -= Buffer.byteLength(text);
          try {
            return text ? JSON.parse(text) : {};
          } catch {
            throw new UniFiApiError('UniFi returned a non-JSON response body.', 'invalid_response', response.status);
          }
        });
        if (retryDelay === undefined) return result;
      } catch (error) {
        if (error instanceof UniFiApiError) throw error;
        if (error instanceof OutboundRedirectError) throw new UniFiApiError(error.message, 'redirect_blocked');
        if (error instanceof ResponseTooLargeError) {
          throw new UniFiApiError('UniFi response exceeded the size limit.', 'invalid_response');
        }
        if (error instanceof UnsafeUrlError) throw new UniFiApiError(error.message, 'config');
        throw new UniFiApiError('Unable to reach UniFi. Check the endpoint and its HTTPS certificate.', 'network');
      }
      await this.sleep(retryDelay);
    }
  }

  // ── URL construction (endpoint assumptions) ──────────────────────────────

  private cloudUrl(path: string, params: Record<string, string | undefined> = {}): URL {
    return this.withParams(new URL(`${this.siteManagerBaseUrl}${path}`), params);
  }

  private withParams(url: URL, params: Record<string, string | undefined>): URL {
    for (const [key, value] of Object.entries(params)) {
      if (typeof value !== 'undefined' && value !== '') url.searchParams.set(key, value);
    }
    return url;
  }

  /** Network Integration API root for a console: connector proxy (cloud) or direct (local). */
  private networkUrl(hostId: string, path: string, params: Record<string, string | undefined> = {}): URL {
    if (this.mode === 'local') {
      return this.withParams(new URL(`${this.localBaseUrl}/proxy/network/integration/v1${path}`), params);
    }
    return this.withParams(
      new URL(
        `${this.siteManagerBaseUrl}/v1/connector/consoles/${encodeURIComponent(hostId)}/proxy/network/integration/v1${path}`
      ),
      params
    );
  }

  // ── Pagination ───────────────────────────────────────────────────────────

  /** Site Manager lists: `{ data: [], nextToken? }`. */
  private async listSiteManager(path: string, params: Record<string, string | undefined> = {}): Promise<Record<string, unknown>[]> {
    const items: Record<string, unknown>[] = [];
    const budget = { remaining: MAX_LIST_BYTES };
    const seenTokens = new Set<string>();
    let nextToken: string | undefined;
    for (let page = 0; page < MAX_PAGES; page += 1) {
      const body = asRecord(
        await this.request(this.cloudUrl(path, { ...params, pageSize: SITE_MANAGER_PAGE_SIZE, nextToken }), budget)
      );
      if (!Array.isArray(body.data)) {
        throw new UniFiApiError('UniFi returned an unexpected list response.', 'invalid_response');
      }
      assertListBounds(body.data, Number(SITE_MANAGER_PAGE_SIZE), items.length);
      items.push(...body.data.map(asRecord));
      const token = asString(body.nextToken);
      if (!token) return items;
      if (seenTokens.has(token)) {
        throw new UniFiApiError('UniFi pagination did not advance; refusing to return a partial list.', 'invalid_response');
      }
      seenTokens.add(token);
      nextToken = token;
    }
    throw new UniFiApiError('UniFi list exceeded the page limit; refusing to return a partial list.', 'invalid_response');
  }

  /** Integration API lists: `{ offset, limit, count, totalCount, data: [] }`. */
  private async listIntegration(hostId: string, path: string): Promise<Record<string, unknown>[]> {
    const items: Record<string, unknown>[] = [];
    const budget = { remaining: MAX_LIST_BYTES };
    let offset = 0;
    for (let page = 0; page < MAX_PAGES; page += 1) {
      const body = asRecord(
        await this.request(this.networkUrl(hostId, path, { offset: String(offset), limit: String(PAGE_LIMIT) }), budget)
      );
      if (!Array.isArray(body.data)) {
        throw new UniFiApiError('UniFi returned an unexpected list response.', 'invalid_response');
      }
      assertListBounds(body.data, PAGE_LIMIT, items.length);
      const data = body.data.map(asRecord);
      items.push(...data);
      offset += data.length;

      const total = typeof body.totalCount === 'number' ? body.totalCount : null;
      if (data.length === 0) {
        if (total !== null && offset < total) {
          throw new UniFiApiError('UniFi returned an empty page before the list was complete.', 'invalid_response');
        }
        return items;
      }
      if (total !== null) {
        if (offset >= total) return items;
      } else if (data.length < PAGE_LIMIT) {
        return items;
      }
    }
    throw new UniFiApiError('UniFi list exceeded the page limit; refusing to return a partial list.', 'invalid_response');
  }

  // ── Public API ───────────────────────────────────────────────────────────

  async testConnection(): Promise<void> {
    const url = this.mode === 'local'
      ? this.networkUrl(UNIFI_LOCAL_HOST_ID, '/sites', { offset: '0', limit: '1' })
      : this.cloudUrl('/v1/hosts', { pageSize: '1' });
    if (!this.fetchImpl) await validateOutboundDns(parseOutboundUrl(url.href, this.policy), this.policy);
    const { data } = asRecord(await this.request(url));
    if (!Array.isArray(data) || data.some((item) => !asString(asRecord(item).id))) {
      throw new UniFiApiError('UniFi returned an unexpected list response.', 'invalid_response');
    }
    assertListBounds(data, 1, 0);
  }

  async listConsoles(): Promise<UniFiConsole[]> {
    if (this.mode === 'local') {
      return [{ hostId: UNIFI_LOCAL_HOST_ID, name: 'Local controller', type: 'local', state: null }];
    }
    const hosts = await this.listSiteManager('/v1/hosts');
    const consoles: UniFiConsole[] = [];
    for (const host of hosts) {
      const hostId = asString(host.id);
      if (!hostId) continue;
      const reported = asRecord(host.reportedState);
      consoles.push({
        hostId,
        name: asString(reported.name) ?? asString(reported.hostname) ?? asString(host.name) ?? hostId,
        type: asString(host.type),
        state: asString(reported.state),
      });
    }
    return consoles;
  }

  /**
   * Lists the Network sites of every console. A console whose listing fails is
   * reported in `failures` instead of aborting the others; callers decide what a
   * failure means (scope sync warns; device sync must fail closed for that host).
   */
  async listSites(): Promise<{ sites: UniFiSite[]; failures: UniFiSiteListFailure[] }> {
    const consoles = await this.listConsoles();
    const sites: UniFiSite[] = [];
    const failures: UniFiSiteListFailure[] = [];
    for (const console of consoles) {
      let page: UniFiSite[];
      try {
        page = await this.listSitesForHost(console);
      } catch (error) {
        if (error instanceof UniFiApiError && error.kind === 'auth') throw error;
        failures.push({
          hostId: console.hostId,
          hostName: console.name,
          message: error instanceof Error ? error.message : String(error),
        });
        continue;
      }
      assertUniFiRecordLimit(sites.length + page.length);
      sites.push(...page);
    }
    return { sites, failures };
  }

  async listSitesForHost(console: Pick<UniFiConsole, 'hostId' | 'name'>): Promise<UniFiSite[]> {
    const rows = await this.listIntegration(console.hostId, '/sites');
    const sites: UniFiSite[] = [];
    for (const row of rows) {
      const siteId = asString(row.id);
      if (!siteId) continue;
      sites.push({
        hostId: console.hostId,
        hostName: console.name,
        siteId,
        name: asString(row.name) ?? asString(row.internalReference) ?? siteId,
      });
    }
    return sites;
  }

  /** Throws if any page fails: a partial device list must never look complete. */
  async listDevices(site: Pick<UniFiSite, 'hostId' | 'siteId'>): Promise<UniFiDevice[]> {
    const rows = await this.listIntegration(site.hostId, `/sites/${encodeURIComponent(site.siteId)}/devices`);
    return rows.map(parseDevice);
  }

  async getDevice(site: Pick<UniFiSite, 'hostId' | 'siteId'>, deviceId: string): Promise<UniFiDevice> {
    const body = await this.request(
      this.networkUrl(site.hostId, `/sites/${encodeURIComponent(site.siteId)}/devices/${encodeURIComponent(deviceId)}`)
    );
    return parseDevice(asRecord(body));
  }
}

/**
 * Parses one Integration API device. List items carry `features` as an array of
 * strings; the detail payload carries an object keyed by feature name, so both
 * are accepted. Every field is optional on purpose.
 */
export function parseDevice(row: Record<string, unknown>): UniFiDevice {
  const features = Array.isArray(row.features)
    ? row.features.filter((value): value is string => typeof value === 'string')
    : Object.keys(asRecord(row.features));
  const uplink = asRecord(row.uplink);
  return {
    id: asString(row.id),
    macAddress: asString(row.macAddress) ?? asString(row.mac),
    ipAddress: asString(row.ipAddress) ?? asString(row.ip),
    name: asString(row.name),
    model: asString(row.model),
    serialNumber: asString(row.serialNumber) ?? asString(row.serial),
    state: asString(row.state) ?? asString(row.status),
    firmwareVersion: asString(row.firmwareVersion) ?? asString(row.version),
    firmwareUpdatable: typeof row.firmwareUpdatable === 'boolean' ? row.firmwareUpdatable : null,
    features,
    uplinkDeviceId: asString(uplink.deviceId),
    stateChangedAt: row.lastStateChangeAt ?? row.stateChangedAt ?? null,
    lastSeenAt: row.lastSeenAt ?? row.lastSeen ?? null,
    raw: row,
  };
}

export interface UniFiClientFactoryOptions {
  /** Override how a 401/403 is recorded; defaults to marking the integration reconnect-required. */
  onAuthFailure?: (status: number) => Promise<void> | void;
}

/**
 * The surface the sync engine, alert fetcher and device strategy consume. Both
 * the single-key UniFiApiClient and the multi-key UniFiFleetClient satisfy it.
 * `unreachable` and the fleet helpers are only populated by the fleet.
 */
export interface UniFiClientSurface {
  testConnection(): Promise<void>;
  listConsoles(): Promise<UniFiConsole[]>;
  listSites(): Promise<{
    sites: UniFiSite[];
    failures: UniFiSiteListFailure[];
    unreachable?: Array<{ hostId: string; name: string; suggestedAction: string }>;
  }>;
  listSitesForHost(console: Pick<UniFiConsole, 'hostId' | 'name'>): Promise<UniFiSite[]>;
  listDevices(site: Pick<UniFiSite, 'hostId' | 'siteId'>): Promise<UniFiDevice[]>;
  getDevice(site: Pick<UniFiSite, 'hostId' | 'siteId'>, deviceId: string): Promise<UniFiDevice>;
  /**
   * Whether an active credential with a stored key still applies to this site.
   * Makes no provider request. Only the fleet implements it.
   */
  canServeSite?(site: Pick<UniFiSite, 'hostId'>): Promise<boolean>;
  /** Forget persisted console routes so the next call per console probes again. */
  invalidateRoutes?(): void;
  getFleetReport?(): Promise<{
    credentials: Array<{ label: string; status: string; consolesReached: number }>;
    unreachableConsoles: Array<{ hostId: string; name: string; suggestedAction: string }>;
  }>;
}

/**
 * Builds the tenant's client. Since the multi-key change this is a
 * UniFiFleetClient composed of one single-key UniFiApiClient per credential;
 * the signature is unchanged. `mode` is only used when the tenant has no
 * credential rows yet (legacy single-key secrets). `options.onAuthFailure`
 * replaces the integration-level reconnect marker, which the fleet only fires
 * when every credential has been rejected.
 */
export async function createUniFiClient(
  tenant: string,
  mode: UniFiConnectionMode = 'site_manager',
  options: UniFiClientFactoryOptions = {}
): Promise<UniFiClientSurface> {
  // Dynamic imports: fleetClient imports this module's values.
  const [{ UniFiFleetClient }, { createPersistentFleetStore }] = await Promise.all([
    import('./fleetClient'),
    import('./credentials/credentialStore'),
  ]);
  const store = createPersistentFleetStore(tenant, { legacyMode: mode });
  return new UniFiFleetClient({
    store,
    onIntegrationAuthFailure: options.onAuthFailure ? () => options.onAuthFailure?.(401) : undefined,
  });
}
