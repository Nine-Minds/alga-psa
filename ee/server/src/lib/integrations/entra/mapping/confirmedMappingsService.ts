import { createTenantKnex, runWithTenant } from '@/lib/db';
import { tenantDb } from '@alga-psa/db';
import type { Knex } from 'knex';
import type {
  EntraMappingPartitionCriteria,
  EntraMappingState,
} from '../../../../interfaces/entra.interfaces';
import {
  decodeEntraMappingPartitionCriteria,
  toNullableBooleanValue,
} from '../entraRowMappers';

export type EntraPortalProvisioningMode =
  | 'inherit'
  | 'disabled'
  | 'built_in'
  | 'workflow_managed';

export interface ConfirmedEntraMapping {
  mappingId: string;
  managedTenantId: string;
  entraTenantId: string;
  clientId: string;
  clientName: string | null;
  displayName: string | null;
  primaryDomain: string | null;
  mappingState: EntraMappingState;
  revision: number;
  partitionCriteria: EntraMappingPartitionCriteria | null;
  deactivateExcludedContacts: boolean | null;
  clientPortalEntraProvisioningMode: EntraPortalProvisioningMode;
  clientPortalEntitlementGroupId: string | null;
  clientPortalEntitlementMembershipMode: 'direct' | 'transitive';
  clientPortalDefaultRoleName: string | null;
  clientPortalWorkflowTarget: string | null;
  clientPortalWorkflowConfig: Record<string, unknown> | null;
  /** Raw count from the latest tenant discovery. */
  sourceUserCount: number;
  /** Completed-sync count when available, otherwise the discovery count. */
  userCount: number;
  userCountSource: 'sync' | 'discovery';
  userCountObservedAt: string | null;
  lastSyncedAt: string | null;
  lastRunStatus: string | null;
}

export interface ListConfirmedEntraMappingsFilter {
  managedTenantId?: string;
  mappingId?: string;
  clientId?: string;
}

function toIso(value: unknown): string | null {
  if (!value) return null;
  return value instanceof Date ? value.toISOString() : String(value);
}

function normalizeProvisioningMode(value: unknown): EntraPortalProvisioningMode {
  if (value === 'disabled' || value === 'built_in' || value === 'workflow_managed') {
    return value;
  }
  return 'inherit';
}

function normalizeRevision(value: unknown): number {
  const parsed = typeof value === 'number' ? value : Number(value);
  return Number.isSafeInteger(parsed) && parsed >= 1 ? parsed : 1;
}

function toNullableRecord(value: unknown): Record<string, unknown> | null {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return null;
}

/**
 * Confirmed tenant-to-client mappings with the client's name and how its last
 * real sync went. Preflights are excluded from "last synced": a preview did not
 * sync anything, and showing it as the last run is exactly the kind of lie this
 * overhaul exists to remove.
 */
export async function listConfirmedEntraMappings(
  tenantId: string,
  filter?: ListConfirmedEntraMappingsFilter
): Promise<ConfirmedEntraMapping[]> {
  return runWithTenant(tenantId, async () => {
    const { knex } = await createTenantKnex();
    return listConfirmedEntraMappingsWithDb(knex, tenantId, filter);
  });
}

/**
 * DB-injected implementation for transaction-backed integration tests.
 */
export async function listConfirmedEntraMappingsWithDb(
  knex: Knex,
  tenantId: string,
  filter?: ListConfirmedEntraMappingsFilter
): Promise<ConfirmedEntraMapping[]> {
  const db = tenantDb(knex, tenantId);

  const managedTenantFilter = filter?.managedTenantId?.trim() || undefined;
  const mappingIdFilter = filter?.mappingId?.trim() || undefined;
  const clientIdFilter = filter?.clientId?.trim() || undefined;

  const query = db.table('entra_client_tenant_mappings as m')
    .where({
      'm.is_active': true,
      'm.mapping_state': 'mapped',
    })
    .select({
      mapping_id: 'm.mapping_id',
      managed_tenant_id: 'm.managed_tenant_id',
      client_id: 'm.client_id',
      mapping_state: 'm.mapping_state',
      revision: 'm.revision',
      partition_criteria: 'm.partition_criteria',
      deactivate_excluded_contacts: 'm.deactivate_excluded_contacts',
      client_portal_entra_provisioning_mode: 'm.client_portal_entra_provisioning_mode',
      client_portal_entitlement_group_id: 'm.client_portal_entitlement_group_id',
      client_portal_entitlement_membership_mode: 'm.client_portal_entitlement_membership_mode',
      client_portal_default_role_name: 'm.client_portal_default_role_name',
      client_portal_workflow_target: 'm.client_portal_workflow_target',
      client_portal_workflow_config: 'm.client_portal_workflow_config',
      entra_tenant_id: 't.entra_tenant_id',
      display_name: 't.display_name',
      primary_domain: 't.primary_domain',
      source_user_count: 't.source_user_count',
      last_seen_at: 't.last_seen_at',
      last_successful_sync_user_count: 't.last_successful_sync_user_count',
      last_successful_sync_at: 't.last_successful_sync_at',
      client_name: 'c.client_name',
    })
    .orderByRaw('coalesce(c.client_name, t.display_name, t.entra_tenant_id) asc, m.client_id asc, m.mapping_id asc');

  if (managedTenantFilter) {
    query.where('m.managed_tenant_id', managedTenantFilter);
  }
  if (mappingIdFilter) {
    query.where('m.mapping_id', mappingIdFilter);
  }
  if (clientIdFilter) {
    query.where('m.client_id', clientIdFilter);
  }

  db.tenantJoin(query, 'entra_managed_tenants as t', 'm.managed_tenant_id', 't.managed_tenant_id');
  db.tenantJoin(query, 'clients as c', 'm.client_id', 'c.client_id');

  const rows = await query;

  const lastRunsQuery = db.table('entra_sync_run_tenants as rt')
    .select({
      managed_tenant_id: 'rt.managed_tenant_id',
      client_id: 'rt.client_id',
      status: 'rt.status',
      completed_at: 'rt.completed_at',
    })
    .orderBy('rt.completed_at', 'desc');

  if (managedTenantFilter) {
    lastRunsQuery.where('rt.managed_tenant_id', managedTenantFilter);
  }

  const lastRuns = await lastRunsQuery;

  const latestByManagedAndClient = new Map<
    string,
    { status: string | null; completedAt: string | null }
  >();
  const latestLegacyByTenant = new Map<
    string,
    { status: string | null; completedAt: string | null }
  >();

  for (const run of lastRuns as Array<Record<string, unknown>>) {
    if (!run.managed_tenant_id) {
      continue;
    }
    const managedTenantId = String(run.managed_tenant_id);
    const clientId = run.client_id ? String(run.client_id) : null;
    const entry = {
      status: run.status ? String(run.status) : null,
      completedAt: toIso(run.completed_at),
    };

    if (clientId) {
      const compositeKey = `${managedTenantId}:${clientId}`;
      if (!latestByManagedAndClient.has(compositeKey)) {
        latestByManagedAndClient.set(compositeKey, entry);
      }
    } else if (!latestLegacyByTenant.has(managedTenantId)) {
      latestLegacyByTenant.set(managedTenantId, entry);
    }
  }

  return (rows as Array<Record<string, unknown>>)
    .filter((row) => row.managed_tenant_id && row.client_id)
    .map((row) => {
      const managedTenantId = String(row.managed_tenant_id);
      const clientId = String(row.client_id);
      const latest =
        latestByManagedAndClient.get(`${managedTenantId}:${clientId}`) ??
        latestLegacyByTenant.get(managedTenantId);
      const hasSyncCount =
        row.last_successful_sync_user_count !== null &&
        row.last_successful_sync_user_count !== undefined;
      const sourceUserCount = Number(row.source_user_count || 0);

      return {
        mappingId: String(row.mapping_id || ''),
        managedTenantId,
        entraTenantId: String(row.entra_tenant_id || ''),
        clientId,
        clientName: row.client_name ? String(row.client_name) : null,
        displayName: row.display_name ? String(row.display_name) : null,
        primaryDomain: row.primary_domain ? String(row.primary_domain) : null,
        mappingState: (row.mapping_state ? String(row.mapping_state) : 'mapped') as EntraMappingState,
        revision: normalizeRevision(row.revision),
        partitionCriteria: decodeEntraMappingPartitionCriteria(row.partition_criteria),
        deactivateExcludedContacts: toNullableBooleanValue(
          row.deactivate_excluded_contacts,
          'deactivate_excluded_contacts'
        ),
        clientPortalEntraProvisioningMode: normalizeProvisioningMode(
          row.client_portal_entra_provisioning_mode
        ),
        clientPortalEntitlementGroupId: row.client_portal_entitlement_group_id
          ? String(row.client_portal_entitlement_group_id)
          : null,
        clientPortalEntitlementMembershipMode:
          row.client_portal_entitlement_membership_mode === 'direct'
            ? ('direct' as const)
            : ('transitive' as const),
        clientPortalDefaultRoleName: row.client_portal_default_role_name
          ? String(row.client_portal_default_role_name)
          : null,
        clientPortalWorkflowTarget: row.client_portal_workflow_target
          ? String(row.client_portal_workflow_target)
          : null,
        clientPortalWorkflowConfig: toNullableRecord(row.client_portal_workflow_config),
        sourceUserCount,
        userCount: hasSyncCount
          ? Number(row.last_successful_sync_user_count)
          : sourceUserCount,
        userCountSource: hasSyncCount ? 'sync' : 'discovery',
        userCountObservedAt: hasSyncCount
          ? toIso(row.last_successful_sync_at)
          : toIso(row.last_seen_at),
        lastSyncedAt: latest?.completedAt || null,
        lastRunStatus: latest?.status || null,
      };
    });
}
