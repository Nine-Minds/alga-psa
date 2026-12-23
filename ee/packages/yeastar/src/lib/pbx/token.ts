import { createClient, type RedisClientType } from 'redis';
import logger from '@alga-psa/core/logger';
import { getSecretProviderInstance } from '@alga-psa/core/secrets';
import { getRedisConfig } from '@alga-psa/event-bus';
import { getYeastarProviderConfig, YEASTAR_PBX_SECRET_NAME } from '../providerState';

/** Seconds shaved off the PBX lifetime so a cached token never expires mid-call. */
const TOKEN_TTL_SAFETY_SECONDS = 60;
const LOCK_TTL_MS = 15_000;
const LOCK_WAIT_MS = 200;
const LOCK_WAIT_ROUNDS = 50;

const DEFAULT_ACCESS_TTL_SECONDS = 1800;
const DEFAULT_REFRESH_TTL_SECONDS = 86_400;

export interface YeastarTokenStore {
  get(key: string): Promise<string | null>;
  setWithTtl(key: string, value: string, ttlSeconds: number): Promise<void>;
  del(key: string): Promise<void>;
  /** Returns true when this caller now holds the lock. */
  acquireLock(key: string, ttlMs: number): Promise<boolean>;
  releaseLock(key: string): Promise<void>;
}

export class YeastarTokenError extends Error {
  constructor(message: string, public readonly status: number | null) {
    super(message);
    this.name = 'YeastarTokenError';
  }
}

/**
 * The PBX allows at most 8 valid access tokens per API application, so every
 * process (app replicas, the Temporal worker, the job runner) shares one
 * cached bundle per tenant instead of minting its own.
 */
export function yeastarTokenKey(tenantId: string): string {
  return `${safePrefix()}yeastar:token:${tenantId}`;
}

function safePrefix(): string {
  try {
    return getRedisConfig().prefix ?? 'alga-psa:';
  } catch {
    return 'alga-psa:';
  }
}

class MemoryTokenStore implements YeastarTokenStore {
  private values = new Map<string, { value: string; expiresAt: number }>();
  private locks = new Map<string, number>();

  async get(key: string): Promise<string | null> {
    const entry = this.values.get(key);
    if (!entry) return null;
    if (entry.expiresAt <= Date.now()) {
      this.values.delete(key);
      return null;
    }
    return entry.value;
  }

  async setWithTtl(key: string, value: string, ttlSeconds: number): Promise<void> {
    this.values.set(key, { value, expiresAt: Date.now() + ttlSeconds * 1000 });
  }

  async del(key: string): Promise<void> {
    this.values.delete(key);
  }

  async acquireLock(key: string, ttlMs: number): Promise<boolean> {
    const until = this.locks.get(key);
    if (until && until > Date.now()) return false;
    this.locks.set(key, Date.now() + ttlMs);
    return true;
  }

  async releaseLock(key: string): Promise<void> {
    this.locks.delete(key);
  }
}

class RedisTokenStore implements YeastarTokenStore {
  constructor(private readonly client: RedisClientType) {}

  async get(key: string): Promise<string | null> {
    return this.client.get(key);
  }

  async setWithTtl(key: string, value: string, ttlSeconds: number): Promise<void> {
    await this.client.set(key, value, { EX: Math.max(1, Math.floor(ttlSeconds)) });
  }

  async del(key: string): Promise<void> {
    await this.client.del(key);
  }

  async acquireLock(key: string, ttlMs: number): Promise<boolean> {
    const result = await this.client.set(`${key}:lock`, '1', { NX: true, PX: ttlMs });
    return result === 'OK';
  }

  async releaseLock(key: string): Promise<void> {
    await this.client.del(`${key}:lock`);
  }
}

let storePromise: Promise<YeastarTokenStore> | null = null;
let storeOverride: YeastarTokenStore | null = null;

/** Tests and single-process tools inject a store; everything else shares Redis. */
export function setYeastarTokenStore(store: YeastarTokenStore | null): void {
  storeOverride = store;
}

/**
 * The shared key/value store. The dial memory rides on the same connection
 * (and the same test override) rather than opening a second one.
 */
export async function getYeastarSharedStore(): Promise<YeastarTokenStore> {
  return defaultStore();
}

/** Redis key prefix, shared so every Yeastar key lands under one namespace. */
export function yeastarKeyPrefix(): string {
  return safePrefix();
}

async function defaultStore(): Promise<YeastarTokenStore> {
  if (storeOverride) return storeOverride;
  if (!storePromise) {
    storePromise = (async () => {
      try {
        const config = getRedisConfig();
        const secretProvider = await getSecretProviderInstance();
        const password =
          (await secretProvider.getAppSecret('redis_password')) || process.env.REDIS_PASSWORD || undefined;
        const client = createClient({ url: config.url, password });
        client.on('error', (error) => {
          logger.error('[Yeastar] Redis token store error', error);
        });
        await client.connect();
        return new RedisTokenStore(client as RedisClientType);
      } catch (error) {
        logger.warn('[Yeastar] Redis unavailable; PBX tokens are cached in memory for this process', {
          error: error instanceof Error ? error.message : String(error),
        });
        return new MemoryTokenStore();
      }
    })();
  }
  return storePromise;
}

/** The cached bundle: both tokens with their absolute expiries, in epoch ms. */
export interface YeastarTokenBundle {
  accessToken: string;
  accessExpiresAt: number;
  refreshToken: string | null;
  refreshExpiresAt: number;
}

export interface YeastarPbxCredentials {
  baseUrl: string;
  clientId: string;
  clientSecret: string;
}

export type YeastarFetch = (input: string, init?: RequestInit) => Promise<Response>;

export function trimBaseUrl(baseUrl: string): string {
  return baseUrl.trim().replace(/\/+$/, '');
}

export const YEASTAR_OPENAPI_BASE = '/openapi/v1.0';

/**
 * Yeastar expects a `User-Agent` on every Open API request and answers 403
 * without one, so it is stated here rather than left to the runtime.
 */
export const YEASTAR_USER_AGENT = 'AlgaPSA-Telephony/1.0';

function num(value: unknown, fallback: number): number {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value))) return Number(value);
  return fallback;
}

function bundleFromPayload(payload: Record<string, unknown> | null, now: number): YeastarTokenBundle | null {
  const accessToken = typeof payload?.access_token === 'string' ? payload.access_token : null;
  if (!accessToken) return null;
  const accessTtl = num(payload?.access_token_expire_time, DEFAULT_ACCESS_TTL_SECONDS);
  const refreshTtl = num(payload?.refresh_token_expire_time, DEFAULT_REFRESH_TTL_SECONDS);
  return {
    accessToken,
    accessExpiresAt: now + accessTtl * 1000,
    refreshToken: typeof payload?.refresh_token === 'string' ? payload.refresh_token : null,
    refreshExpiresAt: now + refreshTtl * 1000,
  };
}

async function postTokenEndpoint(
  credentials: Pick<YeastarPbxCredentials, 'baseUrl'>,
  path: 'get_token' | 'refresh_token',
  body: Record<string, string>,
  fetchImpl: YeastarFetch,
  now: number,
): Promise<YeastarTokenBundle> {
  let response: Response;
  try {
    response = await fetchImpl(`${trimBaseUrl(credentials.baseUrl)}${YEASTAR_OPENAPI_BASE}/${path}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json',
        'user-agent': YEASTAR_USER_AGENT,
      },
      body: JSON.stringify(body),
    });
  } catch (error) {
    throw new YeastarTokenError(
      `Could not reach the PBX: ${error instanceof Error ? error.message : String(error)}`,
      null,
    );
  }
  if (!response.ok) {
    throw new YeastarTokenError(`The PBX refused the credentials (${response.status}).`, response.status);
  }
  const payload = (await response.json().catch(() => null)) as Record<string, unknown> | null;
  const errcode = num(payload?.errcode, 0);
  if (errcode !== 0) {
    // errmsg is a short status word from the PBX ("FAILURE", "INVALID_TOKEN"),
    // never credential material, so it is safe to carry into the message.
    const errmsg = typeof payload?.errmsg === 'string' ? payload.errmsg : '';
    throw new YeastarTokenError(
      `The PBX rejected the ${path === 'get_token' ? 'credentials' : 'refresh token'} (errcode ${errcode}${errmsg ? `: ${errmsg}` : ''}).`,
      response.status,
    );
  }
  const bundle = bundleFromPayload(payload, now);
  if (!bundle) {
    throw new YeastarTokenError('The PBX token response carried no access_token.', response.status);
  }
  return bundle;
}

/** `POST openapi/v1.0/get_token` with the API application's id and secret. */
export async function requestYeastarToken(
  credentials: YeastarPbxCredentials,
  fetchImpl: YeastarFetch = fetch,
  now: number = Date.now(),
): Promise<YeastarTokenBundle> {
  return postTokenEndpoint(
    credentials,
    'get_token',
    { username: credentials.clientId, password: credentials.clientSecret },
    fetchImpl,
    now,
  );
}

/** `POST openapi/v1.0/refresh_token` — cheaper than a new token and keeps the 8-token budget. */
export async function refreshYeastarToken(
  credentials: Pick<YeastarPbxCredentials, 'baseUrl'>,
  refreshToken: string,
  fetchImpl: YeastarFetch = fetch,
  now: number = Date.now(),
): Promise<YeastarTokenBundle> {
  return postTokenEndpoint(credentials, 'refresh_token', { refresh_token: refreshToken }, fetchImpl, now);
}

export async function resolveYeastarPbxCredentials(tenantId: string): Promise<YeastarPbxCredentials | null> {
  const loaded = await getYeastarProviderConfig(tenantId);
  const pbx = loaded?.config.pbx;
  if (!pbx?.baseUrl || !pbx.clientId || !pbx.clientSecretRef) return null;
  const secretProvider = await getSecretProviderInstance();
  const clientSecret = await secretProvider.getTenantSecret(tenantId, pbx.clientSecretRef ?? YEASTAR_PBX_SECRET_NAME);
  if (!clientSecret) return null;
  return { baseUrl: pbx.baseUrl, clientId: pbx.clientId, clientSecret };
}

export interface GetYeastarAccessTokenOptions {
  force?: boolean;
  credentials?: YeastarPbxCredentials;
  fetchImpl?: YeastarFetch;
  store?: YeastarTokenStore;
  now?: () => number;
}

async function sleep(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

function readBundle(raw: string | null): YeastarTokenBundle | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<YeastarTokenBundle>;
    if (typeof parsed?.accessToken !== 'string') return null;
    return {
      accessToken: parsed.accessToken,
      accessExpiresAt: num(parsed.accessExpiresAt, 0),
      refreshToken: typeof parsed.refreshToken === 'string' ? parsed.refreshToken : null,
      refreshExpiresAt: num(parsed.refreshExpiresAt, 0),
    };
  } catch {
    return null;
  }
}

function accessUsable(bundle: YeastarTokenBundle | null, now: number): boolean {
  return Boolean(bundle && bundle.accessExpiresAt - TOKEN_TTL_SAFETY_SECONDS * 1000 > now);
}

function refreshUsable(bundle: YeastarTokenBundle | null, now: number): boolean {
  return Boolean(bundle?.refreshToken && bundle.refreshExpiresAt - TOKEN_TTL_SAFETY_SECONDS * 1000 > now);
}

/**
 * Cached access token for the tenant's API application. Refreshes the
 * existing token before its 30-minute expiry and only falls back to
 * `get_token` when the refresh token is rejected or itself expired, all under
 * a short lock so concurrent callers produce one token request between them.
 */
export async function getYeastarAccessToken(
  tenantId: string,
  options: GetYeastarAccessTokenOptions = {},
): Promise<string> {
  const store = options.store ?? (await defaultStore());
  const clock = options.now ?? Date.now;
  const key = yeastarTokenKey(tenantId);

  const cached = readBundle(await store.get(key));
  if (!options.force && accessUsable(cached, clock())) {
    return cached!.accessToken;
  }

  const credentials = options.credentials ?? (await resolveYeastarPbxCredentials(tenantId));
  if (!credentials) {
    throw new YeastarTokenError('The PBX API credentials are not configured.', null);
  }

  for (let round = 0; round < LOCK_WAIT_ROUNDS; round += 1) {
    if (await store.acquireLock(key, LOCK_TTL_MS)) {
      try {
        const again = readBundle(await store.get(key));
        if (!options.force && accessUsable(again, clock())) {
          return again!.accessToken;
        }
        const bundle = await mintBundle(credentials, again, options.fetchImpl ?? fetch, clock());
        await store.setWithTtl(
          key,
          JSON.stringify(bundle),
          Math.max(30, Math.floor((bundle.refreshExpiresAt - clock()) / 1000) - TOKEN_TTL_SAFETY_SECONDS),
        );
        return bundle.accessToken;
      } finally {
        await store.releaseLock(key);
      }
    }
    await sleep(LOCK_WAIT_MS);
    const raced = readBundle(await store.get(key));
    if (!options.force && accessUsable(raced, clock())) {
      return raced!.accessToken;
    }
  }
  throw new YeastarTokenError('Timed out waiting for another process to refresh the PBX token.', null);
}

/**
 * Refresh when there is a live refresh token, otherwise a fresh `get_token`.
 * Whether a refresh invalidates the old refresh token is undocumented, so the
 * bundle always keeps whatever the PBX last returned.
 */
async function mintBundle(
  credentials: YeastarPbxCredentials,
  cached: YeastarTokenBundle | null,
  fetchImpl: YeastarFetch,
  now: number,
): Promise<YeastarTokenBundle> {
  if (refreshUsable(cached, now)) {
    try {
      return await refreshYeastarToken(credentials, cached!.refreshToken!, fetchImpl, now);
    } catch (error) {
      logger.info('[Yeastar] Refresh token rejected; requesting a new PBX token', {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return requestYeastarToken(credentials, fetchImpl, now);
}

export async function invalidateYeastarToken(tenantId: string, store?: YeastarTokenStore): Promise<void> {
  const target = store ?? (await defaultStore());
  await target.del(yeastarTokenKey(tenantId));
}
