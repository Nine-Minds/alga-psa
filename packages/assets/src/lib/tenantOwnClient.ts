import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import {
  ASSET_MSP_CLIENT_MISMATCH_MESSAGE,
  ASSET_MSP_DEFAULT_COMPANY_MISSING_MESSAGE,
} from './assetValidationMessages';

export interface TenantOwnClient {
  client_id: string;
  client_name: string;
}

/**
 * Resolves the tenant's own default client ID from `tenant_companies` (`is_default = true`).
 *
 * Citus safety: `tenant_companies` is coordinator-local on Citus, so callers must
 * query it alone without SQL-joining it against distributed tables (`clients`, `assets`).
 */
export async function resolveTenantOwnClientId(
  conn: Knex | Knex.Transaction,
  tenant: string,
): Promise<string | null> {
  const row = await tenantDb(conn, tenant)
    .table('tenant_companies')
    .where({ is_default: true })
    .whereNull('deleted_at')
    .first<{ client_id?: string | null }>('client_id');

  const clientId = typeof row?.client_id === 'string' ? row.client_id.trim() : '';
  return clientId || null;
}

/**
 * Resolves the tenant's own default client record (`client_id` and `client_name`) in two
 * separate Citus-safe queries: first `tenant_companies` (`is_default = true`), then `clients`.
 */
export async function resolveTenantOwnClient(
  conn: Knex | Knex.Transaction,
  tenant: string,
): Promise<TenantOwnClient | null> {
  const ownClientId = await resolveTenantOwnClientId(conn, tenant);
  if (!ownClientId) {
    return null;
  }

  const client = await tenantDb(conn, tenant)
    .table('clients')
    .where({ client_id: ownClientId })
    .first<{ client_id: string; client_name?: string | null }>('client_id', 'client_name');

  if (!client?.client_id) {
    return null;
  }

  return {
    client_id: client.client_id,
    client_name: typeof client.client_name === 'string' ? client.client_name.trim() : '',
  };
}

/**
 * Enforces the F087 MSP ownership invariant for asset writes:
 * - When `ownership === 'msp'`, resolves the tenant's own default client (`tenant_companies.is_default = true`).
 *   - Throws `ASSET_MSP_DEFAULT_COMPANY_MISSING_MESSAGE` if no active default company exists.
 *   - Throws `ASSET_MSP_CLIENT_MISMATCH_MESSAGE` if the caller passed a different `client_id`.
 * - When `ownership !== 'msp'`, requires a non-empty `client_id` and returns it unchanged.
 */
export async function resolveEffectiveAssetClientIdForWrite(
  conn: Knex | Knex.Transaction,
  tenant: string,
  ownership: 'client' | 'msp' | undefined,
  requestedClientId: string | null | undefined,
): Promise<string> {
  const normalizedRequested = typeof requestedClientId === 'string' ? requestedClientId.trim() : '';

  if (ownership === 'msp') {
    const ownClient = await resolveTenantOwnClient(conn, tenant);
    if (!ownClient) {
      throw new Error(ASSET_MSP_DEFAULT_COMPANY_MISSING_MESSAGE);
    }
    if (normalizedRequested && normalizedRequested !== ownClient.client_id) {
      throw new Error(ASSET_MSP_CLIENT_MISMATCH_MESSAGE);
    }
    return ownClient.client_id;
  }

  if (!normalizedRequested) {
    throw new Error('Client is required for client-owned assets');
  }

  return normalizedRequested;
}
