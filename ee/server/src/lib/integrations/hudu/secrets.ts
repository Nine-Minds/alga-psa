import { getSecretProviderInstance, type ISecretProvider } from '@alga-psa/core/secrets';
import { getAdminConnection } from '@alga-psa/db/admin';
import type { Knex } from 'knex';
import { parseCredentialEnvelope, readCommittedSecret, readLegacySecrets, withCredentialLock } from '../credentialPersistence';
import { getHuduIntegration, huduInstanceId, type HuduIntegrationRecord } from './huduIntegrationRepository';
import { buildHuduApiBaseUrl } from './outboundUrl';

export const HUDU_SECRET_KEYS = {
  envelope: 'hudu_credential',
  apiKey: 'hudu_api_key',
  baseUrl: 'hudu_base_url',
} as const;
export type HuduSecretKey = (typeof HUDU_SECRET_KEYS)[keyof typeof HUDU_SECRET_KEYS];

const legacyNames = [HUDU_SECRET_KEYS.apiKey, HUDU_SECRET_KEYS.baseUrl];

export const HUDU_ENV_VARS = {
  apiKey: 'HUDU_API_KEY',
  baseUrl: 'HUDU_BASE_URL',
} as const;

export interface HuduCredentials {
  apiKey: string;
  baseUrl: string;
}

export class HuduCredentialsError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'HuduCredentialsError';
  }
}

function reconnect() {
  return new HuduCredentialsError('Reconnect Hudu with the instance URL and a new API key.');
}

export function normalizeHuduCredentials(apiKey: unknown, baseUrl: unknown): HuduCredentials {
  if (typeof apiKey !== 'string' || !apiKey.trim() || typeof baseUrl !== 'string' || !baseUrl.trim()) {
    throw reconnect();
  }
  try {
    // Store the normalized instance URL, preserving paths for subpath installs.
    return { apiKey: apiKey.trim(), baseUrl: buildHuduApiBaseUrl(baseUrl).slice(0, -'/api/v1'.length) };
  } catch {
    throw reconnect();
  }
}

export type HuduConnectionBinding = Pick<HuduIntegrationRecord, 'base_url' | 'is_active' | 'connected_at'>;

function checkConnection(
  credentials: HuduCredentials,
  connection: HuduConnectionBinding | null,
  connectedAt?: string,
): HuduCredentials {
  if (connectedAt !== undefined && (
    typeof connectedAt !== 'string' || !connection?.is_active || !connection.base_url || !connection.connected_at ||
    new Date(connection.connected_at).getTime() !== Date.parse(connectedAt)
  )) throw reconnect();
  if (connection?.base_url && normalizeHuduCredentials(credentials.apiKey, connection.base_url).baseUrl !== credentials.baseUrl) {
    throw reconnect();
  }
  return credentials;
}

type HuduEnvelope = Partial<HuduCredentials & { version: number; connectedAt: string }>;

function parseHuduEnvelope(raw: string): HuduEnvelope | null {
  return parseCredentialEnvelope(raw) as HuduEnvelope | null;
}

async function decode(raw: string, readConnection: () => Promise<HuduConnectionBinding | null>): Promise<HuduCredentials> {
  const payload = parseHuduEnvelope(raw);
  if (payload?.version !== 1) throw reconnect();
  const credentials = normalizeHuduCredentials(payload.apiKey, payload.baseUrl);
  if (payload.baseUrl !== credentials.baseUrl) throw reconnect();
  // The secret provider publishes before the transaction commits. A fresh
  // read can use this envelope only once the row commits the same generation.
  return checkConnection(credentials, await readConnection(), payload.connectedAt);
}

async function writeEnvelope(
  provider: ISecretProvider,
  tenant: string,
  credentials: HuduCredentials,
  connectedAt?: string,
): Promise<void> {
  await provider.setTenantSecret(tenant, HUDU_SECRET_KEYS.envelope, JSON.stringify({ version: 1, ...credentials, connectedAt }));
  // Cleanup must not make a published write appear to have failed.
  for (const name of legacyNames) await provider.deleteTenantSecret(tenant, name).catch(() => undefined);
}

/** Caller holds the tenant credential lock and commits the returned generation to the row. */
export async function publishHuduConnectionCredentials(
  tenant: string,
  credentials: HuduCredentials,
  previousConnectedAt: HuduIntegrationRecord['connected_at'],
): Promise<string> {
  const provider = await getSecretProviderInstance();
  const raw = await readCommittedSecret(provider, tenant, HUDU_SECRET_KEYS.envelope);
  const publishedAt = raw == null ? undefined : parseHuduEnvelope(raw)?.connectedAt;
  const publishedTime = typeof publishedAt === 'string' ? Date.parse(publishedAt) : 0;
  const committedTime = previousConnectedAt ? new Date(previousConnectedAt).getTime() : 0;

  // Never reuse a generation that a reader could have seen, even after a
  // rollback, or when two reconnects run in the same millisecond.
  const connectedAt = new Date(Math.max(Date.now(), (publishedTime || 0) + 1, (committedTime || 0) + 1)).toISOString();
  await writeEnvelope(provider, tenant, credentials, connectedAt);
  return connectedAt;
}

/** Caller holds the tenant credential lock. Delete fallback names before the envelope. */
export async function deleteHuduCredentials(tenant: string): Promise<void> {
  const provider = await getSecretProviderInstance();
  for (const name of legacyNames) await provider.deleteTenantSecret(tenant, name);
  if ((await readLegacySecrets(provider, tenant, legacyNames)).some((value) => value != null)) throw reconnect();
  await provider.deleteTenantSecret(tenant, HUDU_SECRET_KEYS.envelope);
}

export async function resolveHuduCredentials(
  tenantId?: string,
  knex?: Knex,
  connection?: HuduConnectionBinding | null,
): Promise<HuduCredentials> {
  const readEnvironment = () => normalizeHuduCredentials(process.env[HUDU_ENV_VARS.apiKey], process.env[HUDU_ENV_VARS.baseUrl]);
  if (!tenantId) return readEnvironment();

  const provider = await getSecretProviderInstance();
  const read = () => readCommittedSecret(provider, tenantId, HUDU_SECRET_KEYS.envelope);
  const readConnection = async () => connection === undefined
    ? getHuduIntegration(knex ?? await getAdminConnection(), tenantId)
    : connection;
  const raw = await read();
  if (raw != null) return decode(raw, readConnection);
  const hasLegacy = (await readLegacySecrets(provider, tenantId, legacyNames)).some((value) => value != null);
  if (hasLegacy) {
    return withCredentialLock(knex ?? await getAdminConnection(), tenantId, async (trx) => {
      const committed = await read();
      const readLockedConnection = () => getHuduIntegration(trx, tenantId);
      if (committed != null) {
        const credentials = await decode(committed, readLockedConnection);
        return connection === undefined ? credentials : decode(committed, readConnection);
      }
      const [key, url] = await readLegacySecrets(provider, tenantId, legacyNames);
      const credentials = checkConnection(normalizeHuduCredentials(key, url), await readLockedConnection());
      if (connection !== undefined) checkConnection(credentials, connection);
      try {
        await writeEnvelope(provider, tenantId, credentials);
      } catch {
        throw reconnect();
      }
      return credentials;
    });
  }

  // A concurrent migration may have removed the legacy names after our first read.
  const committed = await read();
  if (committed != null) return decode(committed, readConnection);
  const credentials = readEnvironment();
  return checkConnection(credentials, await readConnection());
}

export class HuduConnectionChangedError extends HuduCredentialsError {
  constructor() {
    super('The Hudu connection changed. Reload the connection and retry.');
  }
}

export function assertHuduInstance(row: HuduIntegrationRecord | null, instanceId: string): asserts row is HuduIntegrationRecord {
  if (typeof instanceId !== 'string' || !instanceId || instanceId !== huduInstanceId(row)) {
    throw new HuduConnectionChangedError();
  }
}

// Serialize instance-specific settings writes with connection changes.
// Callers must perform outbound requests before entering this transaction.
export async function writeHuduConnectionSettings<T>(
  knex: Knex,
  tenant: string,
  instanceId: string,
  write: (connection: Knex, row: HuduIntegrationRecord) => Promise<T>,
): Promise<T> {
  return withCredentialLock(knex, tenant, async (trx) => {
    const row = await getHuduIntegration(trx, tenant);
    assertHuduInstance(row, instanceId);
    return write(trx, row);
  });
}
