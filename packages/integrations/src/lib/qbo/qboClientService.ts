import axios, { type AxiosRequestConfig } from 'axios';
import { getSecretProviderInstance, type ISecretProvider } from '@alga-psa/core/secrets';
import { createTenantKnex } from '@alga-psa/db';
import { notifyQboConnectionChanged } from './qboConnectionChangeProvider';
import { getTenantQboEnvironmentSetting } from './qboEnvironmentSettings';
import { retireTerminalDisconnectRecord } from '../providerDisconnect/retire';
import {
  getProviderCredentialWriteDisposition,
  withProviderCredentialLock,
} from '../providerDisconnect/lock';
import { PROVIDER_QBO } from '../providerDisconnect/types';
import type { QboTenantCredentials } from './types';
import { AppError, sanitizeProviderMessage, toSafeProviderError, type SafeProviderError } from '@alga-psa/core';
import type {
  AccountingChangeSet,
  AccountingExternalChange,
  AccountingExternalChangeEntity,
  ExternalCompanyRecord,
  NormalizedCompanyPayload
} from '@alga-psa/types';

const logger = {
  debug: (...args: any[]) => console.debug('[QboClientService]', ...args),
  info: (...args: any[]) => console.info('[QboClientService]', ...args),
  warn: (...args: any[]) => console.warn('[QboClientService]', ...args),
  error: (...args: any[]) => console.error('[QboClientService]', ...args)
};

// Intuit returns an `intuit_tid` header on every API response; their support
// team uses it to locate a request when troubleshooting, so capture it in
// logs and error details.
function extractIntuitTid(headers: unknown): string | undefined {
  if (!headers || typeof headers !== 'object') {
    return undefined;
  }
  const value = (headers as Record<string, unknown>)['intuit_tid'];
  return typeof value === 'string' && value ? value : undefined;
}

// Never log or store a raw AxiosError: its request config carries the
// Authorization header (Bearer/Basic credentials) and request body (refresh
// token), and response bodies can carry customer/invoice data, and these
// logs ship to a shared aggregator. Reduce it to the allowlisted safe fields
// via the shared accounting-provider serializer.
function describeAxiosError(error: unknown, operation?: string): SafeProviderError {
  return toSafeProviderError('qbo', error, { operation });
}

// Env overrides exist so test environments can point at the QBO emulator
// (packages/emulators/qbo), mirroring MICROSOFT_GRAPH_BASE_URL for Graph.
const QBO_TOKEN_ENDPOINT =
  process.env.QBO_OAUTH_TOKEN_URL?.trim() || 'https://oauth.platform.intuit.com/oauth2/v1/tokens/bearer';
const QBO_API_BASE_OVERRIDE = process.env.QBO_API_BASE_URL?.trim() || null;
const QBO_SANDBOX_API_BASE = 'https://sandbox-quickbooks.api.intuit.com/v3/company';
const QBO_PRODUCTION_API_BASE = 'https://quickbooks.api.intuit.com/v3/company';
const TOKEN_EXPIRY_BUFFER_SECONDS = 300;
const QBO_CREDENTIALS_SECRET = 'qbo_credentials';
const QBO_CLIENT_ID_SECRET = 'qbo_client_id';
const QBO_CLIENT_SECRET_SECRET = 'qbo_client_secret';
const QBO_MINOR_VERSION = process.env.QBO_MINOR_VERSION?.trim() || null;
const DEFAULT_QBO_SCOPES = ['com.intuit.quickbooks.accounting'];

export const QBO_TOKEN_URL = QBO_TOKEN_ENDPOINT;
export const QBO_CREDENTIALS_SECRET_NAME = QBO_CREDENTIALS_SECRET;
export const QBO_CLIENT_ID_SECRET_NAME = QBO_CLIENT_ID_SECRET;
export const QBO_CLIENT_SECRET_SECRET_NAME = QBO_CLIENT_SECRET_SECRET;

// Dev/test override for the Intuit token-revocation endpoint; defaults to the
// production host. Lazy so tests can redirect the disconnect revoker at the
// local provider simulator after module load.
export function getQboRevokeUrl(): string {
  return process.env.QBO_OAUTH_REVOKE_URL?.trim() || 'https://developer.api.intuit.com/v2/oauth2/tokens/revoke';
}

const QBO_CLIENT_ID_ENV_FALLBACKS = [
  QBO_CLIENT_ID_SECRET,
  'QBO_CLIENT_ID',
  'QBO_OAUTH_CLIENT_ID'
];

const QBO_CLIENT_SECRET_ENV_FALLBACKS = [
  QBO_CLIENT_SECRET_SECRET,
  'QBO_CLIENT_SECRET',
  'QBO_OAUTH_CLIENT_SECRET'
];

function readTrimmedSecret(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;
}

function resolveEnvSecret(candidateKeys: string[]): string | undefined {
  for (const key of candidateKeys) {
    const value = typeof process !== 'undefined' ? process.env?.[key] : undefined;
    if (typeof value === 'string' && value.trim().length > 0) {
      return value.trim();
    }
  }
  return undefined;
}

async function resolveAppSecret(
  secretProvider: ISecretProvider,
  secretName: string,
  envKeys: string[]
): Promise<string | undefined> {
  const secretValue = await secretProvider.getAppSecret(secretName);
  if (typeof secretValue === 'string' && secretValue.trim().length > 0) {
    return secretValue.trim();
  }
  return resolveEnvSecret(envKeys);
}

export async function getQboClientId(secretProvider?: ISecretProvider): Promise<string | undefined> {
  const provider = secretProvider ?? await getSecretProviderInstance();
  return resolveAppSecret(provider, QBO_CLIENT_ID_SECRET, QBO_CLIENT_ID_ENV_FALLBACKS);
}

export async function getQboClientSecret(secretProvider?: ISecretProvider): Promise<string | undefined> {
  const provider = secretProvider ?? await getSecretProviderInstance();
  return resolveAppSecret(provider, QBO_CLIENT_SECRET_SECRET, QBO_CLIENT_SECRET_ENV_FALLBACKS);
}

export async function getTenantOwnedQboClientId(
  tenantId: string,
  secretProvider?: ISecretProvider
): Promise<string | undefined> {
  const provider = secretProvider ?? await getSecretProviderInstance();
  return readTrimmedSecret(await provider.getTenantSecret(tenantId, QBO_CLIENT_ID_SECRET));
}

export async function getTenantOwnedQboClientSecret(
  tenantId: string,
  secretProvider?: ISecretProvider
): Promise<string | undefined> {
  const provider = secretProvider ?? await getSecretProviderInstance();
  return readTrimmedSecret(await provider.getTenantSecret(tenantId, QBO_CLIENT_SECRET_SECRET));
}

export type QboCredentialSource = 'tenant' | 'app';

export interface ResolvedQboOAuthCredentials {
  clientId: string;
  clientSecret: string;
  source: QboCredentialSource;
}

export async function resolveQboOAuthCredentials(
  tenantId: string,
  secretProvider?: ISecretProvider
): Promise<ResolvedQboOAuthCredentials> {
  const provider = secretProvider ?? await getSecretProviderInstance();
  const [tenantClientId, tenantClientSecret] = await Promise.all([
    getTenantOwnedQboClientId(tenantId, provider),
    getTenantOwnedQboClientSecret(tenantId, provider)
  ]);

  if (tenantClientId && tenantClientSecret) {
    return {
      clientId: tenantClientId,
      clientSecret: tenantClientSecret,
      source: 'tenant'
    };
  }

  if (tenantClientId || tenantClientSecret) {
    throw new AppError(
      'QBO_CONFIG_MISSING',
      'QuickBooks client ID and client secret must both be configured for this tenant before connecting.'
    );
  }

  // Intuit accepts only an app's Development keys against a sandbox company, and
  // the shared deployment app is registered with Production keys. So a tenant
  // that deliberately chose sandbox must bring its own app; falling back to the
  // shared one would fail at sign-in with an opaque Intuit error. Only the
  // explicit tenant setting gates this — a deployment-wide sandbox default
  // (dev, test, self-host with QBO_ENVIRONMENT=sandbox) legitimately uses
  // app-level keys.
  if ((await getExplicitTenantQboEnvironment(tenantId)) === 'sandbox') {
    throw new AppError(
      'QBO_CONFIG_MISSING',
      'Connecting an Intuit sandbox company requires this tenant\'s own Intuit app: save its Development keys (client ID and secret) before connecting. The shared app uses Production keys, which Intuit rejects for sandbox companies.'
    );
  }

  const [appClientId, appClientSecret] = await Promise.all([
    getQboClientId(provider),
    getQboClientSecret(provider)
  ]);

  if (!appClientId || !appClientSecret) {
    throw new AppError(
      'QBO_CONFIG_MISSING',
      'QuickBooks client credentials are not configured for this tenant or the application fallback.'
    );
  }

  return {
    clientId: appClientId,
    clientSecret: appClientSecret,
    source: 'app'
  };
}

export type QboEnvironment = 'sandbox' | 'production';

export function getQboEnvironment(): QboEnvironment {
  const configured = readTrimmedSecret(process.env.QBO_ENVIRONMENT)?.toLowerCase();
  if (configured === 'sandbox' || configured === 'production') {
    return configured;
  }
  if (configured) {
    logger.warn(`Ignoring invalid QBO_ENVIRONMENT value "${configured}"; expected "sandbox" or "production"`);
  }
  return process.env.NODE_ENV === 'production' ? 'production' : 'sandbox';
}

/**
 * The tenant's explicitly chosen Intuit environment, or null when it never
 * chose one. Never falls back to the process-wide value — callers that need a
 * decision use resolveTenantQboEnvironment; callers that need to know whether
 * the tenant itself asked for sandbox use this.
 *
 * A read failure reports "no choice" rather than throwing: the environment is a
 * preference, and an unreadable tenant_settings row must not break a client
 * that would otherwise work on the deployment default.
 */
export async function getExplicitTenantQboEnvironment(tenantId: string): Promise<QboEnvironment | null> {
  if (!tenantId) {
    return null;
  }
  try {
    const { knex } = await createTenantKnex(tenantId);
    return await getTenantQboEnvironmentSetting(knex, tenantId);
  } catch (error) {
    logger.warn(
      { tenantId, error: error instanceof Error ? error.name : 'unknown error' },
      'Could not read the tenant QBO environment setting; falling back to the deployment default'
    );
    return null;
  }
}

/**
 * Effective Intuit environment for a tenant: its own setting when it has one,
 * else the deployment-wide value. A stored connection's own environment (see
 * QboTenantCredentials.environment) outranks both — it is the environment the
 * realm and tokens were actually issued in.
 */
export async function resolveTenantQboEnvironment(tenantId: string): Promise<QboEnvironment> {
  return (await getExplicitTenantQboEnvironment(tenantId)) ?? getQboEnvironment();
}

function computeBaseUrl(envValue?: string | null): string {
  const raw = (envValue || '').trim();
  if (!raw) {
    return 'http://localhost:3000';
  }

  try {
    const parsed = new URL(raw.startsWith('http') ? raw : `https://${raw}`);
    const pathname = parsed.pathname.replace(/\/+$/, '');
    return `${parsed.protocol}//${parsed.host}${pathname}`;
  } catch {
    return 'http://localhost:3000';
  }
}

export async function getQboDeploymentBaseUrl(secretProvider?: ISecretProvider): Promise<string> {
  const provider = secretProvider ?? await getSecretProviderInstance();
  const base =
    process.env.NEXT_PUBLIC_BASE_URL ||
    (await provider.getAppSecret('NEXT_PUBLIC_BASE_URL')) ||
    process.env.NEXTAUTH_URL ||
    (await provider.getAppSecret('NEXTAUTH_URL')) ||
    'http://localhost:3000';

  return computeBaseUrl(base);
}

export async function getQboRedirectUri(secretProvider?: ISecretProvider): Promise<string> {
  const provider = secretProvider ?? await getSecretProviderInstance();
  const override =
    readTrimmedSecret(process.env.QBO_REDIRECT_URI) ??
    readTrimmedSecret(await provider.getAppSecret('QBO_REDIRECT_URI'));
  if (override) {
    return override;
  }
  return `${await getQboDeploymentBaseUrl(provider)}/api/integrations/qbo/callback`;
}

export function getQboOAuthScopes(): string[] {
  const configured = readTrimmedSecret(process.env.QBO_OAUTH_SCOPES);
  if (!configured) {
    return DEFAULT_QBO_SCOPES;
  }

  return configured
    .split(/\s+/)
    .map((scope) => scope.trim())
    .filter(Boolean);
}

export function getQboOAuthScopesString(): string {
  return getQboOAuthScopes().join(' ');
}

export async function getStoredQboCredentialsMap(tenantId: string, options?: { strict?: boolean }): Promise<Record<string, QboTenantCredentials>> {
  const secretProvider = await getSecretProviderInstance();
  const secret = await secretProvider.getTenantSecret(tenantId, QBO_CREDENTIALS_SECRET, options);
  if (secret === undefined || (!options?.strict && !secret)) {
    return {};
  }

  try {
    const allCredentials = JSON.parse(secret) as Record<string, QboTenantCredentials>;
    if (typeof allCredentials !== 'object' || allCredentials === null || (options?.strict && Array.isArray(allCredentials))) {
      if (options?.strict) throw new Error('Invalid QBO connection store');
      logger.warn(`Invalid QBO credentials structure: not an object for tenant ${tenantId}`);
      return {};
    }
    return allCredentials;
  } catch (error) {
    if (options?.strict) throw new Error('Invalid QBO connection store');
    // Parse errors can quote the stored secret payload; log only the error type.
    logger.error(
      `Error parsing QBO credentials for tenant ${tenantId}: ${error instanceof Error ? error.name : 'unknown error'}`
    );
    return {};
  }
}

export async function getDefaultQboRealmId(tenantId: string): Promise<string | null> {
  const allCredentials = await getStoredQboCredentialsMap(tenantId);
  const firstRealmId = Object.keys(allCredentials)[0];
  return firstRealmId ?? null;
}

function isValidQboCredentials(credentials: QboTenantCredentials | undefined, realmId: string): credentials is QboTenantCredentials {
  return Boolean(
    credentials &&
    credentials.accessToken &&
    credentials.refreshToken &&
    credentials.realmId === realmId &&
    credentials.accessTokenExpiresAt &&
    credentials.refreshTokenExpiresAt
  );
}

async function getTenantQboCredentials(tenantId: string, realmId: string): Promise<QboTenantCredentials | null> {
  const allCredentials = await getStoredQboCredentialsMap(tenantId);
  const credentials = allCredentials[realmId];
  if (isValidQboCredentials(credentials, realmId)) {
    return credentials;
  }

  logger.warn(`Invalid or missing QBO credentials for tenant ${tenantId}, realm ${realmId}`);
  return null;
}

export async function upsertStoredQboCredentials(
  tenantId: string,
  credentials: QboTenantCredentials,
  options: { authorizationFlowStartedAt?: string } = {},
): Promise<void> {
  const secretProvider = await getSecretProviderInstance();
  const { knex } = await createTenantKnex(tenantId);

  // The gate check and secret write hold the shared credential-write lock (see
  // providerDisconnect/lock.ts), which disconnect initiation also holds while
  // persisting its record and invalidating outstanding flows. Active records
  // block every write; a finalized record is retired only for an OAuth flow
  // provably started after finalization. Record-read failures fail closed.
  await withProviderCredentialLock(knex, tenantId, PROVIDER_QBO, async (trx) => {
    const disposition = await getProviderCredentialWriteDisposition(
      trx,
      tenantId,
      PROVIDER_QBO,
      options.authorizationFlowStartedAt,
    ).catch(() => 'disconnect_in_progress' as const);
    if (disposition === 'disconnect_in_progress') {
      throw new AppError(
        'QBO_DISCONNECT_IN_PROGRESS',
        'QuickBooks is being disconnected. Finish or finalize the disconnect before connecting again.'
      );
    }
    if (disposition === 'stale_authorization') {
      throw new AppError(
        'QBO_STALE_AUTHORIZATION',
        'This QuickBooks authorization started before the last disconnect completed. Start the connection again.'
      );
    }

    // Reconnect after a completed (or force-finalized) disconnect: retire the
    // stale terminal disconnect record BEFORE the new connection becomes visible
    // to the rest of the system, so the next disconnect starts a fresh cycle
    // instead of short-circuiting on the old finalized row. A pending disconnect
    // record is deliberately left alone — reconnect during an in-flight cycle is
    // blocked upstream. The disconnect service independently treats a terminal
    // record with live credentials as stale (defense in depth).
    await retireTerminalDisconnectRecord(tenantId, PROVIDER_QBO, trx);

    // Read-merge-write inside the lock so concurrent upserts (two realms
    // connecting at once) serialize instead of losing one realm's entry.
    const allCredentials = await getStoredQboCredentialsMap(tenantId);
    allCredentials[credentials.realmId] = credentials;
    await secretProvider.setTenantSecret(tenantId, QBO_CREDENTIALS_SECRET, JSON.stringify(allCredentials));
  });

  logger.info(`Stored QBO credentials for tenant ${tenantId}, realm ${credentials.realmId}`);
  await notifyQboConnectionChanged(tenantId);
}

/**
 * Testing note: don't mock this class method-by-method for multi-step tests.
 * A stateful in-memory QBO implementing this surface (SyncTokens, duplicate
 * names, balances, CDC replay) lives at
 * packages/billing/src/services/accountingSync/testing/qboSimulator.ts —
 * see the README next to it for wiring.
 */
export class QboClientService {
  private tenantId: string;
  private realmId: string;
  private credentials!: QboTenantCredentials;
  // Resolved once in initialize() so the URL builders stay synchronous.
  private environment!: QboEnvironment;

  private constructor(tenantId: string, realmId: string) {
    this.tenantId = tenantId;
    this.realmId = realmId;
  }

  public static async create(tenantId: string, realmId?: string | null): Promise<QboClientService> {
    if (!realmId) {
      realmId = await getDefaultQboRealmId(tenantId);
      if (!realmId) {
        throw new AppError('QBO_SETUP_INCOMPLETE', `No QuickBooks Online connections configured for tenant ${tenantId}`);
      }
    }

    const credentials = await getTenantQboCredentials(tenantId, realmId);
    if (!credentials) {
      throw new AppError('QBO_SETUP_INCOMPLETE', `QBO credentials not found for tenant ${tenantId}, realm ${realmId}`);
    }

    if (credentials.realmId !== realmId) {
      logger.warn({ tenantId, providedRealmId: realmId, credentialRealmId: credentials.realmId }, 'RealmID mismatch between input and stored credentials');
      realmId = credentials.realmId;
    }

    const service = new QboClientService(tenantId, realmId);
    await service.initialize(credentials);
    return service;
  }

  private async initialize(initialCredentials: QboTenantCredentials): Promise<void> {
    this.credentials = initialCredentials;
    // The environment stamped on the stored credentials wins: realm and tokens
    // were issued in that environment and stay valid only there, even if the
    // tenant setting is flipped afterwards.
    this.environment = initialCredentials.environment ?? (await resolveTenantQboEnvironment(this.tenantId));

    if (this.isTokenExpired()) {
      logger.info({ tenantId: this.tenantId, realmId: this.realmId }, 'QBO access token expired or nearing expiry, refreshing...');
      try {
        await this.refreshToken();
      } catch (error) {
        const errorInfo = describeAxiosError(error, 'tokenRefresh');
        logger.error({ tenantId: this.tenantId, realmId: this.realmId, ...errorInfo }, 'Failed to refresh QBO token');
        if (axios.isAxiosError(error) && error.response?.status === 400) {
          throw new AppError('QBO_AUTH_ERROR', 'Failed to refresh QBO token. Please re-authenticate.', { originalError: errorInfo, intuitTid: errorInfo.correlationId });
        }
        throw new AppError('QBO_REFRESH_FAILED', 'An error occurred during QBO token refresh.', { originalError: errorInfo, intuitTid: errorInfo.correlationId });
      }
    }

    await resolveQboOAuthCredentials(this.tenantId);

    logger.debug(
      {
        tenantId: this.tenantId,
        realmId: this.realmId,
        environment: this.environment,
        minorVersion: QBO_MINOR_VERSION
      },
      'QBO client initialized'
    );
  }

  private isTokenExpired(): boolean {
    if (!this.credentials.accessTokenExpiresAt) {
      return true;
    }
    const now = Date.now();
    const expiryTime = new Date(this.credentials.accessTokenExpiresAt).getTime();
    return now >= expiryTime - TOKEN_EXPIRY_BUFFER_SECONDS * 1000;
  }

  private async refreshToken(): Promise<void> {
    const { clientId, clientSecret } = await resolveQboOAuthCredentials(this.tenantId);

    const basicAuth = Buffer.from(`${clientId}:${clientSecret}`).toString('base64');

    try {
      const response = await axios.post(
        QBO_TOKEN_ENDPOINT,
        new URLSearchParams({
          grant_type: 'refresh_token',
          refresh_token: this.credentials.refreshToken
        }),
        {
          headers: {
            'Content-Type': 'application/x-www-form-urlencoded',
            Accept: 'application/json',
            Authorization: `Basic ${basicAuth}`
          }
        }
      );

      const newTokens = response.data;
      const now = Date.now();
      const newCredentialsUpdate: Partial<QboTenantCredentials> = {
        accessToken: newTokens.access_token,
        refreshToken: newTokens.refresh_token,
        accessTokenExpiresAt: new Date(now + newTokens.expires_in * 1000).toISOString(),
        refreshTokenExpiresAt: new Date(now + newTokens.x_refresh_token_expires_in * 1000).toISOString()
      };

      this.credentials = { ...this.credentials, ...newCredentialsUpdate };
      await upsertStoredQboCredentials(this.tenantId, this.credentials);

      logger.info({ tenantId: this.tenantId, realmId: this.realmId }, 'Successfully refreshed QBO token.');
    } catch (error) {
      logger.error(
        { tenantId: this.tenantId, realmId: this.realmId, ...describeAxiosError(error, 'tokenRefresh') },
        'Error refreshing QBO token'
      );
      throw error;
    }
  }

  private isProductionEnvironment(): boolean {
    return this.environment === 'production';
  }

  private getApiBaseUrl(): string {
    if (QBO_API_BASE_OVERRIDE) {
      return QBO_API_BASE_OVERRIDE;
    }
    return this.isProductionEnvironment() ? QBO_PRODUCTION_API_BASE : QBO_SANDBOX_API_BASE;
  }

  private buildCompanyUrl(path: string): string {
    return `${this.getApiBaseUrl()}/${this.realmId}${path}`;
  }

  private getDefaultParams(extraParams?: Record<string, string>): Record<string, string> {
    return {
      ...(QBO_MINOR_VERSION ? { minorversion: QBO_MINOR_VERSION } : {}),
      ...(extraParams ?? {})
    };
  }

  private normalizeEntityType(entityType: string): string {
    return entityType.toLowerCase();
  }

  private extractEntityPayload<T>(payload: any, entityType: string): T {
    if (payload && typeof payload === 'object' && payload[entityType]) {
      return payload[entityType] as T;
    }
    return payload as T;
  }

  private async requestQbo<T>(
    config: AxiosRequestConfig,
    operation: string,
    entityType?: string,
    attempt = 0
  ): Promise<T> {
    try {
      const response = await axios.request<T>({
        ...config,
        headers: {
          Accept: 'application/json',
          Authorization: `Bearer ${this.credentials.accessToken}`,
          ...(config.headers ?? {})
        }
      });

      logger.debug(
        {
          tenantId: this.tenantId,
          realmId: this.realmId,
          operation,
          entityType,
          intuitTid: extractIntuitTid(response.headers)
        },
        'QBO request completed'
      );

      return response.data;
    } catch (error) {
      if (axios.isAxiosError(error)) {
        const status = error.response?.status;
        const intuitTid = extractIntuitTid(error.response?.headers);

        if (status === 401 && attempt === 0) {
          logger.info(
            { tenantId: this.tenantId, realmId: this.realmId, operation, entityType, intuitTid },
            'QBO request returned 401, refreshing token and retrying'
          );
          await this.refreshToken();
          return this.requestQbo<T>(config, operation, entityType, attempt + 1);
        }

        logger.error(
          { tenantId: this.tenantId, realmId: this.realmId, operation, entityType, status, intuitTid },
          'QBO request failed'
        );

        if (status === 404) {
          throw new AppError('QBO_NOT_FOUND', `QBO ${entityType ?? 'entity'} not found.`, {
            originalError: describeAxiosError(error, operation),
            qboOperation: operation,
            qboEntityType: entityType,
            intuitTid
          });
        }

        // The raw response body stays in memory only: mapQboError extracts the
        // stable code/message from it and attaches nothing but allowlisted
        // fields to the AppError.
        const payload = error.response?.data ?? describeAxiosError(error, operation);
        throw this.mapQboError(payload, operation, entityType, intuitTid, status);
      }

      if (error instanceof AppError) {
        throw error;
      }

      throw new AppError('QBO_API_ERROR', 'QuickBooks request failed.', {
        originalError: describeAxiosError(error, operation),
        qboOperation: operation,
        qboEntityType: entityType
      });
    }
  }

  /**
   * QuickBooks Change Data Capture: every Customer/Payment/Invoice/CreditMemo
   * changed (or deleted) since the given ISO timestamp, in one call.
   * QBO caps CDC at 1000 rows per entity; `truncated` signals the caller to
   * poll again soon with the same cursor.
   */
  public async fetchChanges(since: string): Promise<AccountingChangeSet> {
    const CDC_ENTITIES: AccountingExternalChangeEntity[] = ['Customer', 'Payment', 'Invoice', 'CreditMemo', 'RefundReceipt'];
    const url = this.buildCompanyUrl('/cdc');

    const data = await this.requestQbo<any>(
      {
        method: 'GET',
        url,
        params: this.getDefaultParams({
          entities: CDC_ENTITIES.join(','),
          changedSince: since
        })
      },
      'changeDataCapture'
    );

    const changes: AccountingExternalChange[] = [];
    let truncated = false;

    const cdcResponses = Array.isArray(data?.CDCResponse) ? data.CDCResponse : [];
    for (const cdcResponse of cdcResponses) {
      const queryResponses = Array.isArray(cdcResponse?.QueryResponse) ? cdcResponse.QueryResponse : [];
      for (const queryResponse of queryResponses) {
        for (const entityType of CDC_ENTITIES) {
          const rows = queryResponse?.[entityType];
          if (!Array.isArray(rows)) {
            continue;
          }
          if (rows.length >= 1000) {
            truncated = true;
          }
          for (const row of rows) {
            if (!row?.Id) {
              continue;
            }
            changes.push({
              entityType,
              externalId: String(row.Id),
              syncToken: row.SyncToken !== undefined && row.SyncToken !== null ? String(row.SyncToken) : undefined,
              deleted: row.status === 'Deleted',
              updatedAt: row.MetaData?.LastUpdatedTime,
              payload: row
            });
          }
        }
      }
    }

    logger.debug(
      { tenantId: this.tenantId, realmId: this.realmId, since, count: changes.length, truncated },
      'QBO change data capture fetched'
    );

    return { changes, truncated, fetchedAt: new Date().toISOString() };
  }

  public async query<T>(selectQuery: string): Promise<T[]> {
    logger.debug(
      { tenantId: this.tenantId, realmId: this.realmId, query: selectQuery },
      'Executing QBO query'
    );

    if (selectQuery.toUpperCase().includes('COMPANYINFO')) {
      return this.getClientInfo<T>();
    }

    return this.executeQueryRequest<T>(selectQuery);
  }

  private async executeQueryRequest<T>(selectQuery: string): Promise<T[]> {
    const url = this.buildCompanyUrl('/query');

    const data = await this.requestQbo<any>(
      {
        method: 'GET',
        url,
        params: this.getDefaultParams({ query: selectQuery })
      },
      'query'
    );

    const queryResponse = data?.QueryResponse;
    if (!queryResponse || typeof queryResponse !== 'object') {
      return [];
    }

    const entityKey = Object.keys(queryResponse).find((key) =>
      Array.isArray(queryResponse[key])
    );
    if (!entityKey) {
      return [];
    }

    const results = Array.isArray(queryResponse[entityKey])
      ? (queryResponse[entityKey] as T[])
      : [];

    logger.debug(
      {
        tenantId: this.tenantId,
        realmId: this.realmId,
        entityKey,
        count: results.length
      },
      'QBO query succeeded'
    );

    return results;
  }

  /**
   * Company Preferences singleton (Account and Settings). Lets sync surfaces
   * detect company settings that conflict with Alga-driven flows — e.g.
   * SalesFormsPrefs.AutoApplyCredit (ON by default for new QBO companies)
   * races Alga's explicit credit application.
   */
  public async getPreferences<T = any>(): Promise<T | null> {
    const results = await this.query<T>('SELECT * FROM Preferences');
    return results[0] ?? null;
  }

  private async getClientInfo<T>(): Promise<T[]> {
    const url = this.buildCompanyUrl(`/companyinfo/${this.realmId}`);

    const data = await this.requestQbo<any>(
      {
        method: 'GET',
        url,
        params: this.getDefaultParams()
      },
      'getCompanyInfo'
    );

    const companyInfo = data?.CompanyInfo ?? data;
    return companyInfo ? ([companyInfo] as T[]) : [];
  }

  /**
   * `requestId` is Intuit's idempotency key (at most 50 characters): a repeated
   * request with the same key returns the original response instead of writing.
   */
  public async create<T>(entityType: string, data: any, requestId?: string): Promise<T> {
    const normalizedEntityType = this.normalizeEntityType(entityType);
    const url = this.buildCompanyUrl(`/${normalizedEntityType}`);

    logger.debug({ tenantId: this.tenantId, realmId: this.realmId, entityType }, `Creating QBO ${entityType}`);

    const payload = await this.requestQbo<any>(
      {
        method: 'POST',
        url,
        data,
        params: this.getDefaultParams(requestId ? { requestid: requestId } : undefined),
        headers: {
          'Content-Type': 'application/json'
        }
      },
      'create',
      entityType
    );

    return this.extractEntityPayload<T>(payload, entityType);
  }

  async findCustomerByDisplayName(displayName: string): Promise<ExternalCompanyRecord | null> {
    const escaped = displayName.replace(/'/g, "''");
    const results = await this.query<any>(`SELECT Id, DisplayName, SyncToken, PrimaryEmailAddr FROM Customer WHERE DisplayName = '${escaped}'`);
    const customer = Array.isArray(results) && results.length > 0 ? this.unwrapCustomer(results[0]) : null;
    return customer ? this.mapCustomerRecord(customer) : null;
  }

  async createOrUpdateCustomer(payload: NormalizedCompanyPayload): Promise<ExternalCompanyRecord> {
    const existing = await this.findCustomerByDisplayName(payload.name);
    const customerPayload = this.buildCustomerPayload(payload);

    if (existing) {
      const syncToken =
        existing.syncToken ?? (await this.fetchCustomerSyncToken(existing.externalId));
      if (!syncToken) {
        return existing;
      }

      const updated = await this.update<any>('Customer', {
        ...customerPayload,
        Id: existing.externalId,
        SyncToken: syncToken
      });
      return this.mapCustomerRecord(this.unwrapCustomer(updated));
    }

    const created = await this.create<any>('Customer', customerPayload);
    return this.mapCustomerRecord(this.unwrapCustomer(created));
  }

  private buildCustomerPayload(payload: NormalizedCompanyPayload): Record<string, any> {
    const primaryPhone =
      payload.primaryPhone ??
      payload.contacts?.find((contact) => contact.phone)?.phone ??
      null;

    const customer: Record<string, any> = {
      DisplayName: payload.name,
      CompanyName: payload.name
    };

    // A separately-billing profile becomes a QuickBooks sub-customer under the
    // client's parent customer (F118). `Job: true` plus a `ParentRef` is how
    // QuickBooks models "one customer, several billed sub-entities" — the same
    // shape a segmented client already has in Alga. Absent this, the profile
    // would land as an unrelated top-level customer and its balance would stop
    // rolling up to the client.
    if (payload.parentExternalId) {
      customer.Job = true;
      customer.ParentRef = { value: payload.parentExternalId };
    }

    if (payload.primaryEmail) {
      customer.PrimaryEmailAddr = { Address: payload.primaryEmail };
    }

    if (primaryPhone) {
      customer.PrimaryPhone = { FreeFormNumber: primaryPhone };
    }

    if (payload.billingAddress) {
      customer.BillAddr = {
        Line1: payload.billingAddress.line1 ?? undefined,
        Line2: payload.billingAddress.line2 ?? undefined,
        City: payload.billingAddress.city ?? undefined,
        Country: payload.billingAddress.country ?? undefined,
        CountrySubDivisionCode: payload.billingAddress.region ?? undefined,
        PostalCode: payload.billingAddress.postalCode ?? undefined
      };
    }

    if (payload.notes) {
      customer.Notes = payload.notes;
    }

    return customer;
  }

  private async fetchCustomerSyncToken(customerId: string): Promise<string | null> {
    const customer = await this.read<any>('Customer', customerId);
    const record = this.unwrapCustomer(customer);
    return record?.SyncToken ?? null;
  }

  private unwrapCustomer(record: any): any {
    if (!record) {
      return record;
    }
    return record.Customer ?? record;
  }

  private mapCustomerRecord(customer: Record<string, any>): ExternalCompanyRecord {
    return {
      externalId: customer.Id ?? '',
      displayName: customer.DisplayName ?? '',
      syncToken: customer.SyncToken ?? undefined,
      raw: customer
    };
  }

  public async update<T>(entityType: string, data: { Id: string; SyncToken: string; [key: string]: any }): Promise<T> {
    if (!data.Id || !data.SyncToken) {
      throw new AppError('QBO_INVALID_INPUT', `Update operation for ${entityType} requires Id and SyncToken.`);
    }

    const normalizedEntityType = this.normalizeEntityType(entityType);
    const url = this.buildCompanyUrl(`/${normalizedEntityType}`);

    logger.debug({ tenantId: this.tenantId, realmId: this.realmId, entityType }, `Updating QBO ${entityType}`);

    const payload = await this.requestQbo<any>(
      {
        method: 'POST',
        url,
        data,
        params: this.getDefaultParams({ operation: 'update' }),
        headers: {
          'Content-Type': 'application/json'
        }
      },
      'update',
      entityType
    );

    return this.extractEntityPayload<T>(payload, entityType);
  }

  /**
   * Void a QBO Invoice (sets DocStatus=Voided in place).
   */
  public async voidInvoice(id: string, syncToken: string): Promise<any> {
    const url = this.buildCompanyUrl('/invoice');
    logger.debug({ tenantId: this.tenantId, realmId: this.realmId, id }, 'Voiding QBO Invoice');
    const payload = await this.requestQbo<any>(
      {
        method: 'POST',
        url,
        data: { Id: id, SyncToken: syncToken },
        params: this.getDefaultParams({ operation: 'void' }),
        headers: { 'Content-Type': 'application/json' }
      },
      'voidInvoice',
      'Invoice'
    );
    return this.extractEntityPayload<any>(payload, 'Invoice');
  }

  /**
   * Void a QBO Payment: amounts are zeroed, linked balances reopen and
   * "Voided" is prepended to PrivateNote. Conditional on the SyncToken.
   */
  public async voidPayment(id: string, syncToken: string): Promise<any> {
    const url = this.buildCompanyUrl('/payment');
    logger.debug({ tenantId: this.tenantId, realmId: this.realmId, id }, 'Voiding QBO Payment');
    const payload = await this.requestQbo<any>(
      {
        method: 'POST',
        url,
        data: { Id: id, SyncToken: syncToken, sparse: true },
        params: this.getDefaultParams({ operation: 'update', include: 'void' }),
        headers: { 'Content-Type': 'application/json' }
      },
      'voidPayment',
      'Payment'
    );
    return this.extractEntityPayload<any>(payload, 'Payment');
  }

  /**
   * Delete a QBO CreditMemo (QBO has no void for credit memos; delete is the
   * equivalent operation).
   */
  public async deleteCreditMemo(id: string, syncToken: string): Promise<any> {
    const url = this.buildCompanyUrl('/creditmemo');
    logger.debug({ tenantId: this.tenantId, realmId: this.realmId, id }, 'Deleting QBO CreditMemo');
    const payload = await this.requestQbo<any>(
      {
        method: 'POST',
        url,
        data: { Id: id, SyncToken: syncToken },
        params: this.getDefaultParams({ operation: 'delete' }),
        headers: { 'Content-Type': 'application/json' }
      },
      'deleteCreditMemo',
      'CreditMemo'
    );
    return this.extractEntityPayload<any>(payload, 'CreditMemo');
  }

  public async read<T>(entityType: string, id: string): Promise<T | null> {
    const normalizedEntityType = this.normalizeEntityType(entityType);
    const url = this.buildCompanyUrl(`/${normalizedEntityType}/${id}`);

    logger.debug({ tenantId: this.tenantId, realmId: this.realmId, entityType, id }, `Reading QBO ${entityType}`);

    try {
      const payload = await this.requestQbo<any>(
        {
          method: 'GET',
          url,
          params: this.getDefaultParams()
        },
        'read',
        entityType
      );

      return this.extractEntityPayload<T>(payload, entityType);
    } catch (error) {
      const isNotFound =
        error instanceof AppError &&
        (error.code === 'QBO_NOT_FOUND' || error.code === 'QBO_API_ERROR') &&
        error.message.toLowerCase().includes('not found');

      if (isNotFound) {
        logger.warn({ tenantId: this.tenantId, realmId: this.realmId, entityType, id }, `QBO ${entityType} with ID ${id} not found.`);
        return null;
      }

      throw error;
    }
  }

  private mapQboError(err: any, operation: string, entityType?: string, intuitTid?: string, status?: number): AppError {
    let message = `QBO API Error during ${operation}`;
    if (entityType) {
      message += ` on ${entityType}`;
    }
    let code = 'QBO_API_ERROR';

    const qboError =
      err?.Fault?.Error?.[0] ??
      err?.fault?.error?.[0] ??
      null;

    if (qboError) {
      // Keep the stable provider Message and code; omit Detail — it often
      // embeds entity contents (customer names, invoice fields).
      message += `: ${qboError.Message ?? 'Unknown QBO Error'} (Code: ${qboError.code ?? 'N/A'})`;

      // Intuit error codes: 5010 = Stale Object (SyncToken mismatch),
      // 6240 = Duplicate Name Exists. 5010 must be matched before the
      // generic startsWith('5') auth bucket below.
      if (qboError.code === '5010') {
        code = 'QBO_STALE_OBJECT';
        message = `QBO ${entityType || 'entity'} has been updated since it was last read. Please refresh and try again. (SyncToken mismatch)`;
      } else if (qboError.code === '6240') {
        code = 'QBO_DUPLICATE_NAME';
        message = `A QBO ${entityType || 'entity'} with this name already exists. Please use a different name. (Duplicate Name Exists)`;
      } else if (qboError.code?.startsWith('2')) {
        code = 'QBO_VALIDATION_ERROR';
      } else if (qboError.code?.startsWith('4') || qboError.code?.startsWith('5')) {
        code = 'QBO_AUTH_ERROR';
      } else if (qboError.code === '610') {
        code = 'QBO_NOT_FOUND';
        message = `QBO ${entityType || 'entity'} not found.`;
      }
    } else if (typeof err?.message === 'string') {
      message += `: ${err.message}`;
      if (err.message.toLowerCase().includes('not found')) {
        code = 'QBO_NOT_FOUND';
      }
    } else {
      message += ': An unknown error occurred.';
    }

    if (intuitTid) {
      message += ` (intuit_tid: ${intuitTid})`;
    }

    // Allowlisted details only: never attach the provider response body — it
    // can contain customer names, invoice contents, and request metadata.
    return new AppError(code, sanitizeProviderMessage(message), {
      provider: 'qbo',
      status,
      providerErrorCode:
        typeof qboError?.code === 'string' || typeof qboError?.code === 'number'
          ? String(qboError.code)
          : undefined,
      qboOperation: operation,
      qboEntityType: entityType,
      intuitTid
    });
  }
}

export async function getQboClient(tenantId: string, realmId?: string | null): Promise<QboClientService> {
  try {
    return await QboClientService.create(tenantId, realmId);
  } catch (error) {
    logger.error(
      { tenantId, realmId, ...describeAxiosError(error, 'createClient') },
      'Failed to create QBO client service instance'
    );
    if (error instanceof AppError) {
      throw error;
    }
    throw new AppError('QBO_INIT_FAILED', 'Failed to initialize QuickBooks Online connection.', {
      originalError: describeAxiosError(error, 'createClient')
    });
  }
}
