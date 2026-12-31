import { createTenantKnex, runWithTenant } from '@/lib/db';
import { tenantDb } from '@alga-psa/db';
import type { Knex } from 'knex';
import { decodeEntraMappingPartitionCriteria } from '../entraRowMappers';
import { normalizeEntraId, type EntraSiblingMappingRule } from '../ownership';
import {
  EMPTY_ENTRA_USER_FILTER_CONFIG,
  mergeEntraUserFilterConfig,
  parseEntraUserFilterConfig,
  parseEntraUserFilterOverride,
  type EntraUserFilterConfig,
} from '../sync/userFilterConfig';
import type { EntraUserFilterOptions } from '../sync/userFilterPipeline';
import {
  projectDirectoryLicenseHolders,
  selectClientLicenseHolderProjection,
  toResolverSiblingMappingRule,
} from './projectLicenseHolders';
import type {
  EntraClientLicenseHolderProjection,
  EntraDirectoryLicenseHolderProjection,
  ReadClientLicenseHoldersInput,
  ReadDirectoryLicenseHoldersInput,
} from './types';

function requireNonEmptyId(value: unknown, fieldName: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new Error(`Entra license holder read requires a non-empty ${fieldName}.`);
  }
  return value.trim();
}

function toResolverFilterOptions(config: EntraUserFilterConfig): EntraUserFilterOptions {
  return {
    customExclusionPatterns: [...config.exclusionPatterns],
    memberUsersOnly: config.memberUsersOnly,
    licensedUsersOnly: config.licensedUsersOnly,
    includeGroupIds: [...config.includeGroupIds],
    excludeGroupIds: [...config.excludeGroupIds],
    deactivateExcludedContacts: config.deactivateExcludedContacts,
    importSharedMailboxes: config.importSharedMailboxes,
  };
}

interface LoadedDirectoryReadContext {
  readonly entraTenantId: string;
  readonly mappings: readonly EntraSiblingMappingRule[];
  readonly effectiveFilterConfig: EntraUserFilterConfig;
}

/**
 * Strictly read-only loader for a managed directory's external Entra tenant ID,
 * active sibling client mappings, and effective user filter configuration.
 *
 * Uses `tenantDb` and `db.tenantJoin` exclusively; never reads or writes `contacts`,
 * `entra_contact_links`, or billing tables.
 */
async function loadDirectoryReadContextWithDb(
  knex: Knex,
  tenantId: string,
  managedTenantId: string
): Promise<LoadedDirectoryReadContext> {
  const db = tenantDb(knex, tenantId);

  const managedTenantRow = (await db
    .table('entra_managed_tenants')
    .where({ managed_tenant_id: managedTenantId })
    .first(['managed_tenant_id', 'entra_tenant_id'])) as
    | { managed_tenant_id?: unknown; entra_tenant_id?: unknown }
    | undefined;

  if (!managedTenantRow || typeof managedTenantRow.entra_tenant_id !== 'string') {
    throw new Error(
      `Entra managed directory "${managedTenantId}" was not found for tenant "${tenantId}".`
    );
  }

  const entraTenantId = requireNonEmptyId(
    managedTenantRow.entra_tenant_id,
    'entra_managed_tenants.entra_tenant_id'
  );

  const mappingsQuery = db
    .table('entra_client_tenant_mappings as m')
    .where({
      'm.managed_tenant_id': managedTenantId,
      'm.is_active': true,
      'm.mapping_state': 'mapped',
    })
    .whereNotNull('m.client_id')
    .select({
      mapping_id: 'm.mapping_id',
      client_id: 'm.client_id',
      partition_criteria: 'm.partition_criteria',
    })
    .orderBy('m.client_id', 'asc')
    .orderBy('m.mapping_id', 'asc');

  db.tenantJoin(
    mappingsQuery,
    'entra_managed_tenants as t',
    'm.managed_tenant_id',
    't.managed_tenant_id'
  );

  const [mappingRows, settingsRow, overrideRow] = await Promise.all([
    mappingsQuery,
    db.table('entra_sync_settings').first(['user_filter_config']),
    db
      .table('entra_managed_tenant_user_filters')
      .where({ managed_tenant_id: managedTenantId })
      .first(['filter_config'])
      .catch((error: { code?: string }) => {
        if (error?.code === '42P01') {
          return undefined;
        }
        throw error;
      }),
  ]);

  const mappings = (mappingRows as Array<Record<string, unknown>>).map((row) =>
    toResolverSiblingMappingRule({
      mapping_id: String(row.mapping_id ?? ''),
      client_id: row.client_id == null ? null : String(row.client_id),
      partition_criteria: decodeEntraMappingPartitionCriteria(row.partition_criteria),
    })
  );

  const defaults = parseEntraUserFilterConfig(
    (settingsRow as { user_filter_config?: unknown } | undefined)?.user_filter_config
  );
  const override = overrideRow
    ? parseEntraUserFilterOverride((overrideRow as { filter_config?: unknown }).filter_config)
    : null;
  const effectiveFilterConfig = mergeEntraUserFilterConfig(
    defaults || EMPTY_ENTRA_USER_FILTER_CONFIG,
    override
  );

  return {
    entraTenantId,
    mappings,
    effectiveFilterConfig,
  };
}

/**
 * DB-injected read-only directory license-holder projection reader.
 *
 * Loads active sibling rules and effective directory filters through `tenantDb`,
 * validates or collects the directory snapshot, and delegates projection to the
 * pure `projectDirectoryLicenseHolders` core with zero contact or billing writes.
 */
export async function readDirectoryLicenseHoldersWithDb(
  knex: Knex,
  input: ReadDirectoryLicenseHoldersInput
): Promise<EntraDirectoryLicenseHolderProjection> {
  const tenantId = requireNonEmptyId(input.tenantId, 'tenantId');
  const managedTenantId = requireNonEmptyId(input.managedTenantId, 'managedTenantId');

  if (!input.snapshot && !input.adapter) {
    throw new Error(
      'readDirectoryLicenseHoldersWithDb requires either a pre-collected snapshot or an EntraProviderAdapter.'
    );
  }

  const context = await loadDirectoryReadContextWithDb(knex, tenantId, managedTenantId);
  const effectiveFilterOptions =
    input.filterOptions ?? toResolverFilterOptions(context.effectiveFilterConfig);

  let snapshot = input.snapshot;
  if (snapshot) {
    const snapshotEntraTenant = normalizeEntraId(snapshot.entraTenantId);
    const dbEntraTenant = normalizeEntraId(context.entraTenantId);
    if (!snapshotEntraTenant || snapshotEntraTenant !== dbEntraTenant) {
      throw new Error(
        `Snapshot entraTenantId "${snapshot.entraTenantId}" does not match managed directory "${managedTenantId}" Entra tenant "${context.entraTenantId}".`
      );
    }
  } else {
    snapshot = await input.adapter!.collectDirectorySnapshot({
      ...input.snapshotOptions,
      tenant: tenantId,
      managedTenantId,
      entraTenantId: context.entraTenantId,
      siblingMappings: context.mappings,
      includeGroupIds: effectiveFilterOptions.includeGroupIds,
      excludeGroupIds: effectiveFilterOptions.excludeGroupIds,
    });
  }

  return projectDirectoryLicenseHolders({
    tenantId,
    managedTenantId,
    snapshot,
    expectedSnapshotRevision: input.expectedSnapshotRevision,
    mappings: context.mappings,
    filterOptions: effectiveFilterOptions,
    knownIdentityIds: input.knownIdentityIds,
    priorOwnershipByObjectId: input.priorOwnershipByObjectId,
  });
}

/**
 * DB-injected read-only per-client license-holder projection reader.
 */
export async function readClientLicenseHoldersWithDb(
  knex: Knex,
  input: ReadClientLicenseHoldersInput
): Promise<EntraClientLicenseHolderProjection> {
  const clientId = requireNonEmptyId(input.clientId, 'clientId');
  const directoryProjection = await readDirectoryLicenseHoldersWithDb(knex, input);
  return selectClientLicenseHolderProjection(directoryProjection, clientId);
}

/**
 * Tenant-scoped read-only directory license-holder projection reader.
 */
export async function readDirectoryLicenseHolders(
  input: ReadDirectoryLicenseHoldersInput
): Promise<EntraDirectoryLicenseHolderProjection> {
  const tenantId = requireNonEmptyId(input.tenantId, 'tenantId');
  return runWithTenant(tenantId, async () => {
    const { knex } = await createTenantKnex();
    return readDirectoryLicenseHoldersWithDb(knex, input);
  });
}

/**
 * Tenant-scoped read-only per-client license-holder projection reader.
 */
export async function readClientLicenseHolders(
  input: ReadClientLicenseHoldersInput
): Promise<EntraClientLicenseHolderProjection> {
  const tenantId = requireNonEmptyId(input.tenantId, 'tenantId');
  const clientId = requireNonEmptyId(input.clientId, 'clientId');
  return runWithTenant(tenantId, async () => {
    const { knex } = await createTenantKnex();
    return readClientLicenseHoldersWithDb(knex, { ...input, tenantId, clientId });
  });
}
