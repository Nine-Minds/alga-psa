/* eslint-disable custom-rules/no-feature-to-feature-imports -- provider resolution consults stored QBO/Xero connection state (same bridge as the adapters) */
import type { Knex } from 'knex';
import type { AccountingExportAdapter } from '@alga-psa/types';
import { getStoredQboCredentialsMap } from '@alga-psa/integrations/lib/qbo/qboClientService';
import { getStoredXeroConnections } from '@alga-psa/integrations/lib/xero/xeroClientService';
import {
  getDisconnectRecord,
  isProviderDisconnectActive,
  PROVIDER_TYPES,
  type ProviderType
} from '@alga-psa/integrations/lib/providerDisconnect';
import { AccountingAdapterRegistry } from '../../adapters/accounting/registry';
import {
  resolveConnectedAccountingIntegration,
  type AccountingIntegrationSelection,
  type ConnectedAccountingIntegration
} from './connectedAccountingIntegration';

export interface ResolvedSyncTarget {
  integration: ConnectedAccountingIntegration;
  adapter: AccountingExportAdapter;
  refreshTokenExpiresAt: string | null;
  /**
   * The Intuit environment stamped on this QBO connection when it was
   * authorized, or null for a connection predating the stamp (and always for
   * Xero). Callers that need a decision fall back to the tenant setting, then
   * the deployment default. Carried here because resolving the target already
   * reads the stored credentials.
   */
  qboEnvironment: 'sandbox' | 'production' | null;
}

/**
 * Resolve the tenant's connected accounting provider + organisation/connection
 * and the matching adapter for an outbound action. This is the single place
 * Sync Now, queueing, drift resolution and health/status lookups select a
 * provider — no shared path may assume QuickBooks. Callers pass a selection
 * when the user has chosen a specific organisation.
 */
export async function resolveSyncTarget(
  knex: Knex,
  tenantId: string,
  selection: AccountingIntegrationSelection = {}
): Promise<ResolvedSyncTarget | null> {
  const integration = await resolveConnectedAccountingIntegration(knex, tenantId, selection);
  if (!integration) {
    return null;
  }

  const registry = await AccountingAdapterRegistry.createDefault();
  const adapter = registry.get(integration.adapterType);
  if (!adapter) {
    return null;
  }

  let refreshTokenExpiresAt: string | null = null;
  let qboEnvironment: 'sandbox' | 'production' | null = null;
  if (integration.adapterType === 'quickbooks_online') {
    const credentials = await getStoredQboCredentialsMap(tenantId).catch(() => ({} as Record<string, any>));
    refreshTokenExpiresAt = credentials[integration.targetRealm]?.refreshTokenExpiresAt ?? null;
    qboEnvironment = credentials[integration.targetRealm]?.environment ?? null;
  } else {
    const connections = await getStoredXeroConnections(tenantId).catch(() => ({} as Record<string, any>));
    refreshTokenExpiresAt = connections[integration.targetRealm]?.refreshTokenExpiresAt ?? null;
  }

  return { integration, adapter, refreshTokenExpiresAt, qboEnvironment };
}

export type GuardedSyncTargetResolution =
  | { status: 'ready'; target: ResolvedSyncTarget }
  | { status: 'blocked'; provider: ProviderType }
  | { status: 'unavailable' };

/**
 * Guard the resolved provider. When credentials have been removed, the
 * disconnect record can still explain why a requested target is unavailable.
 */
export async function resolveGuardedSyncTarget(
  knex: Knex,
  tenantId: string,
  selection: AccountingIntegrationSelection = {}
): Promise<GuardedSyncTargetResolution> {
  const target = await resolveSyncTarget(knex, tenantId, selection);
  if (target) {
    const provider = target.integration.adapterType;
    if (await isProviderDisconnectActive(knex, tenantId, provider)) {
      return { status: 'blocked', provider };
    }
    return { status: 'ready', target };
  }

  for (const provider of PROVIDER_TYPES) {
    if (selection.preferredAdapterType && selection.preferredAdapterType !== provider) continue;
    const record = await getDisconnectRecord(knex, tenantId, provider);
    if (record && record.status !== 'finalized' &&
        (!selection.preferredTargetRealm || record.targets.some(({ targetId }) => targetId === selection.preferredTargetRealm))) {
      return { status: 'blocked', provider };
    }
  }
  return { status: 'unavailable' };
}
