import { getSecretProviderInstance } from '@alga-psa/core/secrets';
import { getAdminConnection } from '@alga-psa/db/admin';
import type { Knex } from 'knex';
import { parseCredentialEnvelope, readCommittedSecret, readLegacySecrets, withCredentialLock } from '../credentialPersistence';
import { getHuduIntegration } from './huduIntegrationRepository';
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

function decode(raw: string): HuduCredentials {
  const payload = parseCredentialEnvelope(raw) as Partial<HuduCredentials & { version: number }> | null;
  if (payload?.version !== 1) throw reconnect();
  const credentials = normalizeHuduCredentials(payload.apiKey, payload.baseUrl);
  if (payload.baseUrl !== credentials.baseUrl) throw reconnect();
  return credentials;
}

/** Caller holds the tenant credential lock. */
export async function writeHuduCredentials(tenant: string, credentials: HuduCredentials): Promise<void> {
  const provider = await getSecretProviderInstance();
  await provider.setTenantSecret(tenant, HUDU_SECRET_KEYS.envelope, JSON.stringify({ version: 1, ...credentials }));
  // Cleanup must not make a committed write appear to have failed.
  for (const name of legacyNames) await provider.deleteTenantSecret(tenant, name).catch(() => undefined);
}

/** Caller holds the tenant credential lock. Delete fallback names before the envelope. */
export async function deleteHuduCredentials(tenant: string): Promise<void> {
  const provider = await getSecretProviderInstance();
  for (const name of legacyNames) await provider.deleteTenantSecret(tenant, name);
  if ((await readLegacySecrets(provider, tenant, legacyNames)).some((value) => value != null)) throw reconnect();
  await provider.deleteTenantSecret(tenant, HUDU_SECRET_KEYS.envelope);
}

export async function resolveHuduCredentials(tenantId?: string, knex?: Knex): Promise<HuduCredentials> {
  if (tenantId) {
    const provider = await getSecretProviderInstance();
    const read = () => readCommittedSecret(provider, tenantId, HUDU_SECRET_KEYS.envelope);
    const raw = await read();
    if (raw != null) return decode(raw);
    const hasLegacy = (await readLegacySecrets(provider, tenantId, legacyNames)).some((value) => value != null);
    if (hasLegacy) {
      return withCredentialLock(knex ?? await getAdminConnection(), tenantId, async (trx) => {
        const committed = await read();
        if (committed != null) return decode(committed);
        const [key, url] = await readLegacySecrets(provider, tenantId, legacyNames);
        const credentials = normalizeHuduCredentials(key, url);
        const row = await getHuduIntegration(trx, tenantId);
        if (row?.base_url && buildHuduApiBaseUrl(row.base_url) !== buildHuduApiBaseUrl(credentials.baseUrl)) {
          throw reconnect();
        }
        try {
          await writeHuduCredentials(tenantId, credentials);
        } catch {
          throw reconnect();
        }
        return credentials;
      });
    }
    // A concurrent migration may have removed the legacy names after our first read.
    const committed = await read();
    if (committed != null) return decode(committed);
  }
  return normalizeHuduCredentials(process.env[HUDU_ENV_VARS.apiKey], process.env[HUDU_ENV_VARS.baseUrl]);
}
