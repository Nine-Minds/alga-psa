'use server';

/**
 * Hudu connection server actions (EE-only).
 *
 * connect / test / getStatus / disconnect for the per-tenant Hudu connection.
 * Gating mirrors requireHuduUiFlagEnabled (and the Entra action gating): EE
 * tier and `system_settings` RBAC (read=view, update=manage) — enforced on
 * every action.
 *
 * SECURITY: the api key is only ever written to the secret provider
 * (the `hudu_credential` envelope) and is never returned to the
 * client, logged, or included in any status payload. Disconnect deletes both
 * secrets and marks the row inactive but RETAINS company mappings (shared CE
 * table `tenant_external_entity_mappings` is untouched — NFR7).
 */

import logger from '@alga-psa/core/logger';
import { withAuth, hasPermission } from '@alga-psa/auth';
import type { IUserWithRoles } from '@alga-psa/types';
import { TIER_FEATURES } from '@alga-psa/types';
import { assertTierAccess } from 'server/src/lib/tier-gating/assertTierAccess';
import { createTenantKnex } from 'server/src/lib/db';
import { HuduClient, buildHuduApiBaseUrl } from '../../integrations/hudu/huduClient';
import type { HuduErrorKind, HuduValidationResult } from '../../integrations/hudu/huduClient';
import {
  deleteHuduCredentials, normalizeHuduCredentials, publishHuduConnectionCredentials, resolveHuduCredentials,
} from '../../integrations/hudu/secrets';
import { withCredentialLock } from '../../integrations/credentialPersistence';
import { clearHuduReferenceCacheForTenant } from '../../integrations/hudu/referenceData';
import {
  connectHuduIntegration,
  getHuduIntegration,
  huduInstanceId,
  setHuduIntegrationActive,
} from '../../integrations/hudu/huduIntegrationRepository';
import { huduActionErrorMessage } from './huduActionErrors';
import type { HuduSyncStatus } from '../../integrations/hudu/huduIntegrationRepository';
import type { HuduTenantSyncSummary } from '../../integrations/hudu/tenantSync';

export interface HuduAutoSyncStatus {
  enabled: boolean;
  cadence: string;
}

export interface HuduConnectionStatusData {
  connected: boolean;
  isActive: boolean;
  baseUrl: string | null;
  connectedAt: string | null;
  instanceId: string | null;
  lastSyncedAt: string | null;
  passwordAccess: boolean;
  /** Tenant-wide import/sync run state (RMM-style). */
  syncStatus: HuduSyncStatus;
  syncError: string | null;
  lastFullSyncAt: string | null;
  lastSync: HuduTenantSyncSummary | null;
  autoSync: HuduAutoSyncStatus;
  /**
   * Set by connectHudu when the base URL now names a DIFFERENT Hudu instance,
   * so the layout ids and cached company list of the old one were dropped. The
   * card says so; otherwise an admin would find the asset-layout map silently
   * emptied. Absent on every read of the status.
   */
  instanceChanged?: boolean;
}

const DEFAULT_AUTO_SYNC: HuduAutoSyncStatus = { enabled: false, cadence: 'daily' };

function settingsAutoSync(settings: Record<string, unknown> | null | undefined): HuduAutoSyncStatus {
  const raw = settings?.autoSync as Partial<HuduAutoSyncStatus> | undefined;
  if (!raw || typeof raw !== 'object') return DEFAULT_AUTO_SYNC;
  return {
    enabled: raw.enabled === true,
    cadence: typeof raw.cadence === 'string' ? raw.cadence : 'daily',
  };
}

function settingsLastSync(settings: Record<string, unknown> | null | undefined): HuduTenantSyncSummary | null {
  const raw = settings?.last_sync as HuduTenantSyncSummary | undefined;
  return raw && typeof raw === 'object' ? raw : null;
}

export interface HuduTestConnectionData {
  connected: boolean;
  passwordAccess: boolean;
  errorKind?: HuduErrorKind;
  error?: string;
}

export type HuduActionResult<T> =
  | { success: true; data: T }
  | { success: false; error: string; errorKind?: HuduErrorKind };

export interface HuduCredentialsInput {
  baseUrl: string;
  apiKey: string;
}

/**
 * Connect input. `apiKey` may be omitted only when revalidating the currently
 * stored base URL with the already-stored key (the UI never round-trips the
 * stored value, so "blank key" means "keep" for the same instance).
 */
export interface HuduConnectInput {
  baseUrl: string;
  apiKey?: string;
}

type HuduActionPermission = 'read' | 'update';

function withHuduSettingsAccess<TArgs extends unknown[], TResult>(
  requiredPermission: HuduActionPermission,
  handler: (user: IUserWithRoles, context: { tenant: string }, ...args: TArgs) => Promise<TResult>
) {
  return withAuth(async (user, context, ...args: TArgs): Promise<TResult> => {
    if (user.user_type === 'client') {
      throw new Error('Forbidden');
    }

    const allowed = await hasPermission(user, 'system_settings', requiredPermission);
    if (!allowed) {
      throw new Error(`Forbidden: insufficient permissions (${requiredPermission})`);
    }

    await assertTierAccess(TIER_FEATURES.INTEGRATIONS);

    return handler(user, context as { tenant: string }, ...args);
  });
}

function toErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function toIso(value: Date | string | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  return value instanceof Date ? value.toISOString() : String(value);
}

function sameHuduBaseUrl(left: string, right: string): boolean {
  return buildHuduApiBaseUrl(left) === buildHuduApiBaseUrl(right);
}

async function resolveCredentialsForCandidate(
  tenant: string,
  baseUrl: string | undefined,
  apiKey: string | undefined
): Promise<HuduCredentialsInput | null> {
  if (baseUrl && apiKey) {
    return normalizeHuduCredentials(apiKey, baseUrl);
  }

  const stored = await resolveHuduCredentials(tenant);
  const candidateBaseUrl = baseUrl || stored.baseUrl;
  const candidateApiKey = apiKey || stored.apiKey;

  if (!baseUrl || apiKey || sameHuduBaseUrl(candidateBaseUrl, stored.baseUrl)) {
    return normalizeHuduCredentials(candidateApiKey, candidateBaseUrl);
  }

  return null;
}

function settingsPasswordAccess(settings: Record<string, unknown> | null | undefined): boolean {
  return settings?.password_access === true;
}

async function validateCandidate(
  tenant: string,
  credentials: HuduCredentialsInput
): Promise<HuduValidationResult> {
  const client = new HuduClient({
    tenantId: tenant,
    credentials: { apiKey: credentials.apiKey, baseUrl: credentials.baseUrl },
  });
  return client.validateConnection();
}

/**
 * Connect Hudu: validate the candidate credentials against the live instance,
 * store them via the secret provider, and upsert the tenant's connection row
 * as active. The api key never leaves the secret provider. A blank/omitted
 * apiKey keeps the already-stored key (the UI never round-trips the value).
 */
export const connectHudu = withHuduSettingsAccess(
  'update',
  async (_user, { tenant }, input: HuduConnectInput): Promise<HuduActionResult<HuduConnectionStatusData>> => {
    try {
      const baseUrl = input?.baseUrl?.trim();
      const apiKey = input?.apiKey?.trim();
      if (!baseUrl) {
        return { success: false, error: 'Hudu base URL and API key are required.' };
      }

      const credentials = await resolveCredentialsForCandidate(tenant, baseUrl, apiKey);
      if (!credentials) {
        return { success: false, error: 'Hudu API key is required when changing the base URL.' };
      }

      const validation = await validateCandidate(tenant, credentials);
      if (!validation.ok || !validation.connected) {
        return {
          success: false,
          error: validation.error?.message ?? 'Hudu connection validation failed.',
          errorKind: validation.error?.kind,
        };
      }

      const { knex } = await createTenantKnex(tenant);
      // Whether this connection now points at a DIFFERENT Hudu. Read before the
      // row is written, because the stored base URL is what it is compared to.
      const connection = await withCredentialLock(knex, tenant, async (trx) => {
        if (!apiKey) {
          // The probe ran outside the lock. A rotation or disconnect may have
          // completed since it read the pair we reused.
          const current = await resolveHuduCredentials(tenant, trx).catch(() => null);
          if (current?.apiKey !== credentials.apiKey || current.baseUrl !== credentials.baseUrl) return null;
        }
        const previous = await getHuduIntegration(trx, tenant);
        const previousBaseUrl = previous?.base_url?.trim();
        let instanceChanged = Boolean(previousBaseUrl);
        if (previousBaseUrl) {
          try {
            instanceChanged = !sameHuduBaseUrl(previousBaseUrl, credentials.baseUrl);
          } catch {
            // An old HTTP or otherwise invalid endpoint is a different destination.
          }
        }

        const connectedAt = await publishHuduConnectionCredentials(tenant, credentials, previous?.connected_at ?? null);
        // Preserve sync configuration on key rotation. Different instances
        // invalidate settings that refer to records on the old instance.
        const row = await connectHuduIntegration(trx, tenant, {
          baseUrl: credentials.baseUrl,
          connectedAt,
          passwordAccess: validation.passwordAccess,
          previousInstanceId: huduInstanceId(previous),
          resetInstanceScopedSettings: instanceChanged,
        });
        return { row, instanceChanged };
      });
      if (!connection) {
        return { success: false, error: 'Hudu credentials changed during validation. Retry with the current connection details.' };
      }
      const { row, instanceChanged } = connection;

      if (instanceChanged) {
        // Cached lists were fetched from the old instance.
        clearHuduReferenceCacheForTenant(tenant);
      }

      logger.info('[HuduActions] Hudu connected', { tenant, instanceChanged });

      return {
        success: true,
        data: {
          connected: true,
          isActive: true,
          baseUrl: row.base_url,
          connectedAt: toIso(row.connected_at),
          instanceId: huduInstanceId(row),
          lastSyncedAt: toIso(row.last_synced_at),
          passwordAccess: validation.passwordAccess,
          syncStatus: row.sync_status ?? 'idle',
          syncError: row.sync_error ?? null,
          lastFullSyncAt: toIso(row.last_full_sync_at),
          lastSync: settingsLastSync(row.settings),
          autoSync: settingsAutoSync(row.settings),
          instanceChanged,
        },
      };
    } catch (error) {
      const message = huduActionErrorMessage(error, 'Unable to connect Hudu. Please try again.');
      logger.error('[HuduActions] connectHudu failed', { tenant, error: message });
      return { success: false, error: message };
    }
  }
);

/**
 * Test the Hudu connection. With candidate credentials, validates them without
 * storing anything; without, validates the currently stored credentials.
 * Returns connected + password-access capability, or a typed error shape.
 */
export const testHuduConnection = withHuduSettingsAccess(
  'update',
  async (_user, { tenant }, input?: Partial<HuduCredentialsInput>): Promise<HuduActionResult<HuduTestConnectionData>> => {
    try {
      const baseUrl = input?.baseUrl?.trim();
      const apiKey = input?.apiKey?.trim();

      const credentials = await resolveCredentialsForCandidate(tenant, baseUrl, apiKey);
      if (!credentials) {
        return { success: false, error: 'Hudu API key is required when changing the base URL.' };
      }

      const validation: HuduValidationResult = await validateCandidate(tenant, credentials);

      if (!validation.ok || !validation.connected) {
        return {
          success: true,
          data: {
            connected: false,
            passwordAccess: false,
            errorKind: validation.error?.kind,
            error: validation.error?.message ?? 'Hudu connection validation failed.',
          },
        };
      }

      return {
        success: true,
        data: { connected: true, passwordAccess: validation.passwordAccess },
      };
    } catch (error) {
      logger.error('[HuduActions] testHuduConnection failed', { tenant, error: toErrorMessage(error) });
      return { success: false, error: huduActionErrorMessage(error, 'Unable to test the Hudu connection. Please try again.') };
    }
  }
);

/**
 * Current connection state. SECURITY: the payload never contains the api key —
 * only connection metadata (base_url, flags, timestamps, capability).
 */
export const getHuduConnectionStatus = withHuduSettingsAccess(
  'read',
  async (_user, { tenant }): Promise<HuduActionResult<HuduConnectionStatusData>> => {
    try {
      const { knex } = await createTenantKnex(tenant);
      const row = await getHuduIntegration(knex, tenant);

      if (!row) {
        return {
          success: true,
          data: {
            connected: false,
            isActive: false,
            baseUrl: null,
            connectedAt: null,
            instanceId: null,
            lastSyncedAt: null,
            passwordAccess: false,
            syncStatus: 'idle',
            syncError: null,
            lastFullSyncAt: null,
            lastSync: null,
            autoSync: DEFAULT_AUTO_SYNC,
          },
        };
      }

      const credentials = row.is_active ? await resolveHuduCredentials(tenant, knex, row) : null;

      return {
        success: true,
        data: {
          connected: row.is_active,
          isActive: row.is_active,
          baseUrl: row.base_url ? credentials?.baseUrl ?? row.base_url : null,
          connectedAt: toIso(row.connected_at),
          instanceId: huduInstanceId(row),
          lastSyncedAt: toIso(row.last_synced_at),
          passwordAccess: settingsPasswordAccess(row.settings),
          syncStatus: row.sync_status ?? 'idle',
          syncError: row.sync_error ?? null,
          lastFullSyncAt: toIso(row.last_full_sync_at),
          lastSync: settingsLastSync(row.settings),
          autoSync: settingsAutoSync(row.settings),
        },
      };
    } catch (error) {
      logger.error('[HuduActions] getHuduConnectionStatus failed', { tenant, error: toErrorMessage(error) });
      return { success: false, error: huduActionErrorMessage(error, 'Unable to load Hudu connection status. Please try again.') };
    }
  }
);

/**
 * Disconnect Hudu: delete both tenant secrets and mark the connection row
 * inactive. Company mappings in the shared CE table
 * `tenant_external_entity_mappings` are deliberately RETAINED (FR4/NFR7).
 */
export const disconnectHudu = withHuduSettingsAccess(
  'update',
  async (_user, { tenant }): Promise<HuduActionResult<{ disconnected: true }>> => {
    try {
      const { knex } = await createTenantKnex(tenant);
      await withCredentialLock(knex, tenant, async (trx) => {
        await deleteHuduCredentials(tenant);
        await setHuduIntegrationActive(trx, tenant, false);
      });

      // T111: drop this tenant's cached Hudu lists so a reconnect with a new
      // key can never be served data fetched under the old credentials.
      clearHuduReferenceCacheForTenant(tenant);

      logger.info('[HuduActions] Hudu disconnected', { tenant });

      return { success: true, data: { disconnected: true } };
    } catch (error) {
      logger.error('[HuduActions] disconnectHudu failed', { tenant, error: toErrorMessage(error) });
      return { success: false, error: huduActionErrorMessage(error, 'Unable to disconnect Hudu. Please try again.') };
    }
  }
);
