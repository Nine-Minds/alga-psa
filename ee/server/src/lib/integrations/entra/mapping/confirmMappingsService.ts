import { randomUUID } from 'node:crypto';
import { createTenantKnex, runWithTenant } from '@/lib/db';
import { tenantDb } from '@alga-psa/db';
import type { Knex } from 'knex';
import type {
  EntraMappingPartitionCriteria,
  EntraMappingPartitionCriteriaInput,
} from '../../../../interfaces/entra.interfaces';
import {
  decodeEntraMappingPartitionCriteria,
  encodeEntraMappingPartitionCriteria,
  normalizeEntraMappingPartitionCriteria,
  toNullableBooleanValue,
} from '../entraRowMappers';
import { normalizeSnapshotId } from '../snapshot/helpers';
import { isEntraSharedDirectoryWritesEnabled } from './sharedDirectoryCapability';
import {
  EntraMappingRevisionConflictError,
  EntraMappingValidationError,
  hasPositivePartitionSelector,
} from './validation';

export type ConfirmEntraMappingState =
  | 'mapped'
  | 'create_new'
  | 'skip_for_now'
  | 'needs_review';

export type EntraPortalProvisioningMode =
  | 'inherit'
  | 'disabled'
  | 'built_in'
  | 'workflow_managed';

export type EntraEntitlementMembershipMode = 'direct' | 'transitive';

export interface ConfirmEntraMappingInput {
  mappingId?: string | null;
  managedTenantId: string;
  clientId?: string | null;
  mappingState?: ConfirmEntraMappingState;
  confidenceScore?: number | null;
  partitionCriteria?: EntraMappingPartitionCriteriaInput | null;
  deactivateExcludedContacts?: boolean | null;
  expectedRevision?: number | null;
  revision?: number | null;
  clientPortalEntraProvisioningMode?: EntraPortalProvisioningMode;
  clientPortalEntitlementGroupId?: string | null;
  clientPortalEntitlementMembershipMode?: EntraEntitlementMembershipMode;
  clientPortalDefaultRoleName?: string | null;
  clientPortalWorkflowTarget?: string | null;
  clientPortalWorkflowConfig?: Record<string, unknown> | null;
}

export interface ConfirmedMappingRecord {
  mappingId: string;
  managedTenantId: string;
  clientId: string | null;
  mappingState: string;
  revision: number;
}

export interface ConfirmEntraMappingsResult {
  confirmedMappings: number;
  mappings?: ConfirmedMappingRecord[];
}

export interface ValidateEntraDirectoryGroupsInput {
  tenant: string;
  managedTenantId: string;
  entraTenantId: string;
  partitionGroupIds: string[];
  entitlementGroupIds: string[];
}

export interface ConfirmEntraMappingsParams {
  tenant: string;
  userId: string;
  mappings: ConfirmEntraMappingInput[];
  allowSharedDirectoryWrites?: boolean;
  validateDirectoryGroups?: (input: ValidateEntraDirectoryGroupsInput) => Promise<void>;
}

interface NormalizedConfirmMapping {
  mappingId: string | null;
  managedTenantId: string;
  clientId: string | null;
  mappingState: ConfirmEntraMappingState;
  confidenceScore: number | null | undefined;
  partitionCriteria: EntraMappingPartitionCriteria | null | undefined;
  deactivateExcludedContacts: boolean | null | undefined;
  expectedRevision: number | null | undefined;
  clientPortalEntraProvisioningMode: EntraPortalProvisioningMode | undefined;
  clientPortalEntitlementGroupId: string | null | undefined;
  clientPortalEntitlementMembershipMode: EntraEntitlementMembershipMode | undefined;
  clientPortalDefaultRoleName: string | null | undefined;
  clientPortalWorkflowTarget: string | null | undefined;
  clientPortalWorkflowConfig: Record<string, unknown> | null | undefined;
}

interface ActiveMappingDbRow {
  mapping_id: string;
  managed_tenant_id?: string;
  client_id: string | null;
  mapping_state: string | null;
  confidence_score?: number | null;
  partition_criteria?: unknown;
  deactivate_excluded_contacts?: unknown;
  revision?: unknown;
  client_portal_entra_provisioning_mode?: string | null;
  client_portal_entitlement_group_id?: string | null;
  client_portal_entitlement_membership_mode?: string | null;
  client_portal_default_role_name?: string | null;
  client_portal_workflow_target?: string | null;
  client_portal_workflow_config?: unknown;
}

interface ManagedTenantDbRow {
  managed_tenant_id?: string;
  entra_tenant_id: string;
  primary_domain: string | null;
}

function compareCanonical(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function normalizeMappingState(input: ConfirmEntraMappingInput): ConfirmEntraMappingState {
  if (input.mappingState !== undefined) {
    if (
      input.mappingState === 'mapped' ||
      input.mappingState === 'create_new' ||
      input.mappingState === 'skip_for_now' ||
      input.mappingState === 'needs_review'
    ) {
      return input.mappingState;
    }
    throw new EntraMappingValidationError(
      `Unsupported mappingState "${String(input.mappingState)}".`,
      'INVALID_MAPPING_STATE'
    );
  }
  const requestedClientId = input.clientId ? String(input.clientId).trim() : '';
  if (requestedClientId) {
    return 'mapped';
  }
  return 'skip_for_now';
}

function normalizeProvisioningMode(
  value: unknown,
  fallback: EntraPortalProvisioningMode = 'inherit'
): EntraPortalProvisioningMode {
  if (
    value === 'inherit' ||
    value === 'disabled' ||
    value === 'built_in' ||
    value === 'workflow_managed'
  ) {
    return value;
  }
  return fallback;
}

function normalizeProvisioningModeInput(
  value: unknown
): EntraPortalProvisioningMode | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (
    value === 'inherit' ||
    value === 'disabled' ||
    value === 'built_in' ||
    value === 'workflow_managed'
  ) {
    return value;
  }
  throw new EntraMappingValidationError(
    `Unsupported clientPortalEntraProvisioningMode "${String(value)}".`,
    'INVALID_PROVISIONING_MODE'
  );
}

function normalizeEntitlementMembershipMode(
  value: unknown,
  fallback: EntraEntitlementMembershipMode = 'transitive'
): EntraEntitlementMembershipMode {
  if (value === 'direct' || value === 'transitive') {
    return value;
  }
  return fallback;
}

function validateEntitlementMembershipModeInput(
  value: unknown
): EntraEntitlementMembershipMode | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (value === 'direct' || value === 'transitive') {
    return value;
  }
  throw new EntraMappingValidationError(
    `Unsupported clientPortalEntitlementMembershipMode "${String(value)}".`,
    'INVALID_ENTITLEMENT_MEMBERSHIP_MODE'
  );
}

function normalizeConfidenceScoreInput(value: unknown): number | null | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (value === null) {
    return null;
  }
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value;
  }
  throw new EntraMappingValidationError(
    'confidenceScore must be a finite number or null.',
    'INVALID_CONFIDENCE_SCORE'
  );
}

function normalizeWorkflowConfigInput(
  value: unknown
): Record<string, unknown> | null | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (value === null) {
    return null;
  }
  if (typeof value === 'object' && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  throw new EntraMappingValidationError(
    'clientPortalWorkflowConfig must be a plain object or null.',
    'INVALID_WORKFLOW_CONFIG'
  );
}

function normalizeExpectedRevision(
  input: ConfirmEntraMappingInput
): number | null | undefined {
  const raw = input.expectedRevision !== undefined ? input.expectedRevision : input.revision;
  if (raw === undefined) {
    return undefined;
  }
  if (raw === null) {
    return null;
  }
  if (typeof raw === 'number' && Number.isSafeInteger(raw) && raw >= 1) {
    return raw;
  }
  throw new EntraMappingValidationError(
    'expectedRevision must be a positive integer.',
    'INVALID_REVISION'
  );
}

function normalizeDeactivateExcludedContactsInput(
  value: unknown
): boolean | null | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (value === null) {
    return null;
  }
  if (typeof value === 'boolean') {
    return value;
  }
  throw new EntraMappingValidationError(
    'deactivateExcludedContacts must be a boolean or null.',
    'INVALID_DEACTIVATE_EXCLUDED_CONTACTS'
  );
}

function normalizePartitionCriteriaInput(
  value: EntraMappingPartitionCriteriaInput | null | undefined
): EntraMappingPartitionCriteria | null | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (value === null) {
    return null;
  }
  try {
    return normalizeEntraMappingPartitionCriteria(value);
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : 'Invalid partition criteria.';
    throw new EntraMappingValidationError(message, 'INVALID_PARTITION_CRITERIA');
  }
}

function normalizeRowRevision(value: unknown): number {
  const parsed = typeof value === 'number' ? value : Number(value);
  return Number.isSafeInteger(parsed) && parsed >= 1 ? parsed : 1;
}

function dedupeGroupIds(ids: Iterable<string>): string[] {
  const byNormalized = new Map<string, string>();
  for (const raw of ids) {
    const trimmed = raw.trim();
    const key = normalizeSnapshotId(trimmed);
    if (key && !byNormalized.has(key)) {
      byNormalized.set(key, trimmed);
    }
  }
  return [...byNormalized.values()].sort(compareCanonical);
}

function resolvePortalFields(
  mapping: NormalizedConfirmMapping,
  carryForward: ActiveMappingDbRow | undefined
) {
  const existingProvisioningMode = normalizeProvisioningMode(
    carryForward?.client_portal_entra_provisioning_mode
  );
  const clientPortalEntraProvisioningMode =
    mapping.clientPortalEntraProvisioningMode === undefined
      ? existingProvisioningMode
      : normalizeProvisioningMode(mapping.clientPortalEntraProvisioningMode);

  // LEVERAGE: friction mapping-carry-forward — portal fields are hand-carried here when mapping rows are replaced.
  const clientPortalEntitlementGroupId =
    mapping.clientPortalEntitlementGroupId === undefined
      ? carryForward?.client_portal_entitlement_group_id
        ? String(carryForward.client_portal_entitlement_group_id)
        : null
      : mapping.clientPortalEntitlementGroupId;

  const existingMembershipMode = normalizeEntitlementMembershipMode(
    carryForward?.client_portal_entitlement_membership_mode
  );
  const clientPortalEntitlementMembershipMode =
    mapping.clientPortalEntitlementMembershipMode === undefined
      ? existingMembershipMode
      : normalizeEntitlementMembershipMode(mapping.clientPortalEntitlementMembershipMode);

  const clientPortalDefaultRoleName =
    mapping.clientPortalDefaultRoleName === undefined
      ? carryForward?.client_portal_default_role_name
        ? String(carryForward.client_portal_default_role_name)
        : null
      : mapping.clientPortalDefaultRoleName;

  const clientPortalWorkflowTarget =
    mapping.clientPortalWorkflowTarget === undefined
      ? carryForward?.client_portal_workflow_target
        ? String(carryForward.client_portal_workflow_target)
        : null
      : mapping.clientPortalWorkflowTarget;

  const existingWorkflowConfig =
    carryForward?.client_portal_workflow_config &&
    typeof carryForward.client_portal_workflow_config === 'object' &&
    !Array.isArray(carryForward.client_portal_workflow_config)
      ? (carryForward.client_portal_workflow_config as Record<string, unknown>)
      : null;

  const clientPortalWorkflowConfig =
    mapping.clientPortalWorkflowConfig === undefined
      ? existingWorkflowConfig
      : mapping.clientPortalWorkflowConfig;

  return {
    clientPortalEntraProvisioningMode,
    clientPortalEntitlementGroupId,
    clientPortalEntitlementMembershipMode,
    clientPortalDefaultRoleName,
    clientPortalWorkflowTarget,
    clientPortalWorkflowConfig,
  };
}

function matchExistingActiveRow(
  submitted: NormalizedConfirmMapping,
  existingActiveRows: ActiveMappingDbRow[],
  existingActiveById: ReadonlyMap<string, ActiveMappingDbRow>,
  existingActiveByClientId: ReadonlyMap<string, ActiveMappingDbRow>,
  isLegacySingleOperation: boolean
): {
  matchedRow: ActiveMappingDbRow | undefined;
  carryForwardRow: ActiveMappingDbRow | undefined;
} {
  if (submitted.mappingId) {
    const matched = existingActiveById.get(submitted.mappingId);
    if (!matched) {
      throw new EntraMappingValidationError(
        `Mapping "${submitted.mappingId}" was not found for managed directory "${submitted.managedTenantId}".`,
        'MAPPING_NOT_FOUND'
      );
    }
    if (
      !isLegacySingleOperation &&
      matched.client_id &&
      submitted.clientId &&
      String(matched.client_id) !== submitted.clientId
    ) {
      throw new EntraMappingValidationError(
        'Cannot change the client on an existing shared mapping row through confirm; use remap instead.',
        'CANNOT_RETARGET_SHARED_MAPPING'
      );
    }
    return { matchedRow: matched, carryForwardRow: matched };
  }

  if (submitted.clientId) {
    const byClient = existingActiveByClientId.get(submitted.clientId);
    if (byClient) {
      return { matchedRow: byClient, carryForwardRow: byClient };
    }
    if (isLegacySingleOperation && existingActiveRows.length === 1) {
      return { matchedRow: undefined, carryForwardRow: existingActiveRows[0] };
    }
    return { matchedRow: undefined, carryForwardRow: undefined };
  }

  const existingUnassigned = existingActiveRows.find((row) => !row.client_id);
  if (existingUnassigned) {
    return { matchedRow: existingUnassigned, carryForwardRow: existingUnassigned };
  }
  if (isLegacySingleOperation && existingActiveRows.length === 1) {
    return { matchedRow: undefined, carryForwardRow: existingActiveRows[0] };
  }
  return { matchedRow: undefined, carryForwardRow: undefined };
}

export async function confirmEntraMappingsWithDb(
  knex: Knex | Knex.Transaction,
  params: ConfirmEntraMappingsParams
): Promise<ConfirmEntraMappingsResult> {
  if (params.mappings.length === 0) {
    return { confirmedMappings: 0 };
  }

  const allowSharedDirectoryWrites =
    params.allowSharedDirectoryWrites ?? isEntraSharedDirectoryWritesEnabled();

  const normalizedByManagedTenant = new Map<string, NormalizedConfirmMapping[]>();

  for (const mapping of params.mappings) {
    const managedTenantId = String(mapping.managedTenantId || '').trim();
    if (!managedTenantId) {
      throw new EntraMappingValidationError(
        'managedTenantId is required for every mapping row.',
        'MISSING_MANAGED_TENANT_ID'
      );
    }

    const mappingId =
      mapping.mappingId !== undefined && mapping.mappingId !== null
        ? String(mapping.mappingId).trim() || null
        : null;
    const mappingState = normalizeMappingState(mapping);
    const requestedClientId = mapping.clientId ? String(mapping.clientId).trim() || null : null;

    if (mappingState === 'mapped' && !requestedClientId) {
      throw new EntraMappingValidationError(
        'A mapped Entra tenant decision requires a client ID.',
        'MISSING_CLIENT_ID'
      );
    }
    if (mappingState !== 'mapped' && requestedClientId) {
      throw new EntraMappingValidationError(
        `Mapping state "${mappingState}" cannot specify a client ID.`,
        'UNEXPECTED_CLIENT_ID'
      );
    }

    const clientId = mappingState === 'mapped' ? requestedClientId : null;
    const confidenceScore = normalizeConfidenceScoreInput(mapping.confidenceScore);

    const partitionCriteria = normalizePartitionCriteriaInput(mapping.partitionCriteria);
    const deactivateExcludedContacts = normalizeDeactivateExcludedContactsInput(
      mapping.deactivateExcludedContacts
    );
    const expectedRevision = normalizeExpectedRevision(mapping);

    const clientPortalEntitlementMembershipMode = validateEntitlementMembershipModeInput(
      mapping.clientPortalEntitlementMembershipMode
    );
    const clientPortalEntraProvisioningMode = normalizeProvisioningModeInput(
      mapping.clientPortalEntraProvisioningMode
    );
    const clientPortalEntitlementGroupId =
      mapping.clientPortalEntitlementGroupId === undefined
        ? undefined
        : mapping.clientPortalEntitlementGroupId
          ? String(mapping.clientPortalEntitlementGroupId).trim() || null
          : null;
    const clientPortalDefaultRoleName =
      mapping.clientPortalDefaultRoleName === undefined
        ? undefined
        : mapping.clientPortalDefaultRoleName === null
          ? null
          : String(mapping.clientPortalDefaultRoleName || '').trim() || null;
    const clientPortalWorkflowTarget =
      mapping.clientPortalWorkflowTarget === undefined
        ? undefined
        : mapping.clientPortalWorkflowTarget === null
          ? null
          : String(mapping.clientPortalWorkflowTarget || '').trim() || null;
    const clientPortalWorkflowConfig = normalizeWorkflowConfigInput(
      mapping.clientPortalWorkflowConfig
    );

    const bucket = normalizedByManagedTenant.get(managedTenantId) || [];
    bucket.push({
      mappingId,
      managedTenantId,
      clientId,
      mappingState,
      confidenceScore,
      partitionCriteria,
      deactivateExcludedContacts,
      expectedRevision,
      clientPortalEntraProvisioningMode,
      clientPortalEntitlementGroupId,
      clientPortalEntitlementMembershipMode,
      clientPortalDefaultRoleName,
      clientPortalWorkflowTarget,
      clientPortalWorkflowConfig,
    });
    normalizedByManagedTenant.set(managedTenantId, bucket);
  }

  const sortedManagedTenantIds = [...normalizedByManagedTenant.keys()].sort(compareCanonical);

  // Per-directory structural checks before any external calls or transaction locks.
  for (const managedTenantId of sortedManagedTenantIds) {
    const group = normalizedByManagedTenant.get(managedTenantId)!;
    const seenClientIds = new Set<string>();
    const seenMappingIds = new Set<string>();
    let hasUnassigned = false;

    for (const row of group) {
      if (row.mappingState !== 'mapped') {
        hasUnassigned = true;
      }
      if (row.clientId) {
        if (seenClientIds.has(row.clientId)) {
          throw new EntraMappingValidationError(
            `Duplicate client "${row.clientId}" submitted for the same managed directory.`,
            'DUPLICATE_CLIENT'
          );
        }
        seenClientIds.add(row.clientId);
      }
      if (row.mappingId) {
        if (seenMappingIds.has(row.mappingId)) {
          throw new EntraMappingValidationError(
            `Duplicate mappingId "${row.mappingId}" submitted for the same managed directory.`,
            'DUPLICATE_MAPPING_ID'
          );
        }
        seenMappingIds.add(row.mappingId);
      }
    }

    if (hasUnassigned && group.length > 1) {
      throw new EntraMappingValidationError(
        'Unassigned mapping decisions cannot be combined with sibling client mappings for the same directory.',
        'MIXED_UNASSIGNED_AND_MAPPED'
      );
    }

    if (!allowSharedDirectoryWrites && group.length > 1) {
      throw new EntraMappingValidationError(
        'Shared multi-client Entra directory mappings are not enabled.',
        'SHARED_DIRECTORY_WRITES_DISABLED'
      );
    }
  }

  // External directory group validation runs OUTSIDE the write transaction so
  // network calls to Graph/CIPP never hold database locks.
  if (params.validateDirectoryGroups) {
    const readDb = tenantDb(knex, params.tenant);
    const managedTenantRows = (await readDb
      .table('entra_managed_tenants')
      .whereIn('managed_tenant_id', sortedManagedTenantIds)
      .select(['managed_tenant_id', 'entra_tenant_id'])) as Array<{
      managed_tenant_id: string;
      entra_tenant_id: string;
    }>;

    const entraTenantByManagedId = new Map<string, string>();
    for (const row of managedTenantRows) {
      if (row.managed_tenant_id && row.entra_tenant_id) {
        entraTenantByManagedId.set(String(row.managed_tenant_id), String(row.entra_tenant_id));
      }
    }

    const activeRowsAll = (await readDb
      .table('entra_client_tenant_mappings')
      .where({ is_active: true })
      .whereIn('managed_tenant_id', sortedManagedTenantIds)
      .select([
        'mapping_id',
        'managed_tenant_id',
        'client_id',
        'mapping_state',
        'partition_criteria',
        'client_portal_entitlement_group_id',
      ])) as ActiveMappingDbRow[];

    const activeRowsByManagedId = new Map<string, ActiveMappingDbRow[]>();
    for (const row of activeRowsAll) {
      if (!row.managed_tenant_id) continue;
      const key = String(row.managed_tenant_id);
      const list = activeRowsByManagedId.get(key) || [];
      list.push(row);
      activeRowsByManagedId.set(key, list);
    }

    const pendingGroupValidations: ValidateEntraDirectoryGroupsInput[] = [];

    for (const managedTenantId of sortedManagedTenantIds) {
      const entraTenantId = entraTenantByManagedId.get(managedTenantId);
      if (!entraTenantId) {
        throw new EntraMappingValidationError('Managed tenant was not found.', 'MANAGED_TENANT_NOT_FOUND');
      }

      const group = normalizedByManagedTenant.get(managedTenantId)!;
      const existingActiveRows = activeRowsByManagedId.get(managedTenantId) || [];
      const existingById = new Map(existingActiveRows.map((row) => [String(row.mapping_id), row]));
      const existingByClientId = new Map(
        existingActiveRows
          .filter((row) => row.client_id)
          .map((row) => [String(row.client_id), row])
      );
      const existingMappedCount = existingActiveRows.filter(
        (row) => row.client_id && row.mapping_state === 'mapped'
      ).length;
      const isLegacySingleOperation = existingMappedCount <= 1 && group.length === 1;

      const partitionGroupIds: string[] = [];
      const entitlementGroupIds: string[] = [];

      for (const submitted of group) {
        const { carryForwardRow } = matchExistingActiveRow(
          submitted,
          existingActiveRows,
          existingById,
          existingByClientId,
          isLegacySingleOperation
        );

        const effectiveCriteria =
          submitted.partitionCriteria !== undefined
            ? submitted.partitionCriteria
            : decodeEntraMappingPartitionCriteria(carryForwardRow?.partition_criteria);
        if (effectiveCriteria?.groupIds.length) {
          partitionGroupIds.push(...effectiveCriteria.groupIds);
        }

        const effectiveEntitlementGroupId =
          submitted.clientPortalEntitlementGroupId !== undefined
            ? submitted.clientPortalEntitlementGroupId
            : carryForwardRow?.client_portal_entitlement_group_id
              ? String(carryForwardRow.client_portal_entitlement_group_id)
              : null;
        if (effectiveEntitlementGroupId) {
          entitlementGroupIds.push(effectiveEntitlementGroupId);
        }
      }

      const uniquePartitionGroups = dedupeGroupIds(partitionGroupIds);
      const uniqueEntitlementGroups = dedupeGroupIds(entitlementGroupIds);

      if (uniquePartitionGroups.length > 0 || uniqueEntitlementGroups.length > 0) {
        pendingGroupValidations.push({
          tenant: params.tenant,
          managedTenantId,
          entraTenantId,
          partitionGroupIds: uniquePartitionGroups,
          entitlementGroupIds: uniqueEntitlementGroups,
        });
      }
    }

    for (const validationInput of pendingGroupValidations) {
      await params.validateDirectoryGroups(validationInput);
    }
  }

  const now = knex.fn.now();
  let confirmedMappings = 0;
  const persistedMappings: ConfirmedMappingRecord[] = [];

  await knex.transaction(async (trx) => {
    const db = tenantDb(trx, params.tenant);

    // 1. Lock every target managed directory row in canonical sorted order to
    //    serialize concurrent sibling-set edits without deadlocks.
    const lockedManagedTenants = new Map<string, ManagedTenantDbRow>();
    for (const managedTenantId of sortedManagedTenantIds) {
      const managedTenantQuery = db.table('entra_managed_tenants').where({
        managed_tenant_id: managedTenantId,
      });
      const managedTenant = (await (
        typeof managedTenantQuery.forUpdate === 'function'
          ? managedTenantQuery.forUpdate()
          : managedTenantQuery
      ).first(['managed_tenant_id', 'entra_tenant_id', 'primary_domain'])) as
        | ManagedTenantDbRow
        | undefined;

      if (!managedTenant) {
        throw new EntraMappingValidationError(
          'Managed tenant was not found.',
          'MANAGED_TENANT_NOT_FOUND'
        );
      }
      lockedManagedTenants.set(managedTenantId, managedTenant);
    }

    // 2. Verify every submitted client belongs to this PSA tenant.
    const distinctClientIds = Array.from(
      new Set(
        sortedManagedTenantIds.flatMap((managedTenantId) =>
          (normalizedByManagedTenant.get(managedTenantId) || [])
            .map((row) => row.clientId)
            .filter((id): id is string => Boolean(id))
        )
      )
    );
    if (distinctClientIds.length > 0) {
      const existingClientRows = (await db
        .table('clients')
        .whereIn('client_id', distinctClientIds)
        .select(['client_id'])) as Array<{ client_id: string }>;
      const knownClientIds = new Set(existingClientRows.map((row) => String(row.client_id)));
      const missingClientId = distinctClientIds.find((id) => !knownClientIds.has(id));
      if (missingClientId) {
        throw new EntraMappingValidationError(
          'Selected client does not belong to this workspace.',
          'CLIENT_NOT_FOUND'
        );
      }
    }

    // 3. Validate complete sibling set, revisions, positive selectors, and persist atomically.
    for (const managedTenantId of sortedManagedTenantIds) {
      const managedTenant = lockedManagedTenants.get(managedTenantId)!;
      const group = normalizedByManagedTenant.get(managedTenantId)!;

      const existingActiveRows = (await db.table('entra_client_tenant_mappings')
        .where({
          managed_tenant_id: managedTenantId,
          is_active: true,
        })
        .select([
          'mapping_id',
          'client_id',
          'mapping_state',
          'confidence_score',
          'partition_criteria',
          'deactivate_excluded_contacts',
          'revision',
          'client_portal_entra_provisioning_mode',
          'client_portal_entitlement_group_id',
          'client_portal_entitlement_membership_mode',
          'client_portal_default_role_name',
          'client_portal_workflow_target',
          'client_portal_workflow_config',
        ])) as ActiveMappingDbRow[];

      const existingActiveMapped = existingActiveRows.filter(
        (row) => row.client_id && row.mapping_state === 'mapped'
      );
      const existingActiveUnassigned = existingActiveRows.filter((row) => !row.client_id);

      const existingActiveById = new Map(
        existingActiveRows.map((row) => [String(row.mapping_id), row])
      );
      const existingActiveByClientId = new Map(
        existingActiveRows
          .filter((row) => row.client_id)
          .map((row) => [String(row.client_id), row])
      );

      const submittedMappedRows = group.filter(
        (row) => row.mappingState === 'mapped' && Boolean(row.clientId)
      );
      const isLegacySingleOperation =
        existingActiveMapped.length <= 1 && group.length === 1;
      const isSharedDirectory =
        existingActiveMapped.length > 1 || submittedMappedRows.length > 1;

      if (!allowSharedDirectoryWrites && (existingActiveMapped.length > 1 || submittedMappedRows.length > 1)) {
        throw new EntraMappingValidationError(
          'Shared multi-client Entra directory mappings are not enabled.',
          'SHARED_DIRECTORY_WRITES_DISABLED'
        );
      }

      const matchedExistingMappedIds = new Set<string>();
      const preparedRows = group.map((submitted) => {
        const { matchedRow, carryForwardRow } = matchExistingActiveRow(
          submitted,
          existingActiveRows,
          existingActiveById,
          existingActiveByClientId,
          isLegacySingleOperation
        );

        if (matchedRow && matchedRow.client_id && matchedRow.mapping_state === 'mapped') {
          matchedExistingMappedIds.add(String(matchedRow.mapping_id));
        }

        // Optimistic revision check
        const revisionTarget = matchedRow ?? (isLegacySingleOperation ? carryForwardRow : undefined);
        if (revisionTarget) {
          const currentRevision = normalizeRowRevision(revisionTarget.revision);
          if (submitted.expectedRevision !== undefined && submitted.expectedRevision !== null) {
            if (submitted.expectedRevision !== currentRevision) {
              throw new EntraMappingRevisionConflictError(
                'Mapping was modified by another request. Reload the directory mappings and try again.'
              );
            }
          } else if (isSharedDirectory) {
            throw new EntraMappingValidationError(
              'Shared directory updates must include expectedRevision for every existing client mapping.',
              'MISSING_EXPECTED_REVISION'
            );
          }
        } else if (submitted.expectedRevision !== undefined && submitted.expectedRevision !== null) {
          throw new EntraMappingRevisionConflictError(
            'Expected revision was supplied for a mapping that is no longer active.'
          );
        }

        const effectiveConfidenceScore =
          submitted.confidenceScore !== undefined
            ? submitted.confidenceScore
            : typeof carryForwardRow?.confidence_score === 'number'
              ? carryForwardRow.confidence_score
              : carryForwardRow?.confidence_score !== null &&
                  carryForwardRow?.confidence_score !== undefined &&
                  Number.isFinite(Number(carryForwardRow.confidence_score))
                ? Number(carryForwardRow.confidence_score)
                : null;

        const effectivePartitionCriteria =
          submitted.partitionCriteria !== undefined
            ? submitted.partitionCriteria
            : decodeEntraMappingPartitionCriteria(carryForwardRow?.partition_criteria);

        const effectiveDeactivateExcludedContacts =
          submitted.deactivateExcludedContacts !== undefined
            ? submitted.deactivateExcludedContacts
            : toNullableBooleanValue(
                carryForwardRow?.deactivate_excluded_contacts,
                'deactivate_excluded_contacts'
              );

        const portalFields = resolvePortalFields(submitted, carryForwardRow);

        return {
          submitted,
          matchedRow,
          effectiveConfidenceScore,
          effectivePartitionCriteria,
          effectiveDeactivateExcludedContacts,
          portalFields,
        };
      });

      // Shared directories must include every currently active assigned sibling
      // so confirm never silently drops/orphans a client.
      if (!isLegacySingleOperation) {
        const missingExistingSibling = existingActiveMapped.find(
          (row) => !matchedExistingMappedIds.has(String(row.mapping_id))
        );
        if (missingExistingSibling) {
          throw new EntraMappingValidationError(
            'Shared directory updates must include every active client mapping. Use unmap to remove a client.',
            'INCOMPLETE_SIBLING_SET'
          );
        }
      }

      // Every row in a multi-client sibling set (including untouched carried-forward
      // rows) must have at least one positive partition selector.
      if (submittedMappedRows.length > 1) {
        for (const prepared of preparedRows) {
          if (!hasPositivePartitionSelector(prepared.effectivePartitionCriteria)) {
            throw new EntraMappingValidationError(
              'Every client in a shared Entra directory must configure at least one positive partition selector (security or Microsoft 365 group, email domain, or UPN suffix).',
              'MISSING_POSITIVE_SELECTOR'
            );
          }
        }
      }

      const maxExistingRevision = existingActiveRows.reduce(
        (max, row) => Math.max(max, normalizeRowRevision(row.revision)),
        0
      );
      const nextRevision = maxExistingRevision + 1;

      // Deactivate superseded rows before inserting new active rows so partial
      // unique indexes remain satisfied throughout the transaction.
      const updatingIds = new Set(
        preparedRows
          .filter(
            (prepared) =>
              prepared.matchedRow &&
              String(prepared.matchedRow.client_id || '') === String(prepared.submitted.clientId || '') &&
              prepared.matchedRow.mapping_state === prepared.submitted.mappingState
          )
          .map((prepared) => String(prepared.matchedRow!.mapping_id))
      );

      if (isLegacySingleOperation && preparedRows.length === 1 && updatingIds.size === 0) {
        await db.table('entra_client_tenant_mappings')
          .where({
            managed_tenant_id: managedTenantId,
            is_active: true,
          })
          .update({
            is_active: false,
            updated_at: now,
          });
      } else if (submittedMappedRows.length > 0 && existingActiveUnassigned.length > 0) {
        const unassignedIdsToDeactivate = existingActiveUnassigned
          .map((row) => String(row.mapping_id))
          .filter((id) => !updatingIds.has(id));
        if (unassignedIdsToDeactivate.length > 0) {
          await db
            .table('entra_client_tenant_mappings')
            .whereIn('mapping_id', unassignedIdsToDeactivate)
            .update({
              is_active: false,
              updated_at: now,
            });
        }
      }

      for (const prepared of preparedRows) {
        const {
          submitted,
          matchedRow,
          effectiveConfidenceScore,
          effectivePartitionCriteria,
          effectiveDeactivateExcludedContacts,
          portalFields,
        } = prepared;
        const { mappingState, clientId } = submitted;
        const encodedPartitionCriteria = encodeEntraMappingPartitionCriteria(
          effectivePartitionCriteria
        );

        let persistedMappingId: string;
        if (
          matchedRow &&
          String(matchedRow.client_id || '') === String(clientId || '') &&
          matchedRow.mapping_state === mappingState
        ) {
          persistedMappingId = String(matchedRow.mapping_id);
          await db
            .table('entra_client_tenant_mappings')
            .where({ mapping_id: persistedMappingId })
            .update({
              confidence_score: effectiveConfidenceScore,
              partition_criteria: encodedPartitionCriteria,
              deactivate_excluded_contacts: effectiveDeactivateExcludedContacts,
              revision: nextRevision,
              client_portal_entra_provisioning_mode: portalFields.clientPortalEntraProvisioningMode,
              client_portal_entitlement_group_id: portalFields.clientPortalEntitlementGroupId,
              client_portal_entitlement_membership_mode:
                portalFields.clientPortalEntitlementMembershipMode,
              client_portal_default_role_name: portalFields.clientPortalDefaultRoleName,
              client_portal_workflow_target: portalFields.clientPortalWorkflowTarget,
              client_portal_workflow_config: portalFields.clientPortalWorkflowConfig,
              decided_by: params.userId,
              decided_at: now,
              updated_at: now,
            });
        } else {
          persistedMappingId = randomUUID();
          await db.table('entra_client_tenant_mappings').insert({
            mapping_id: persistedMappingId,
            tenant: params.tenant,
            managed_tenant_id: managedTenantId,
            client_id: clientId,
            mapping_state: mappingState,
            confidence_score: effectiveConfidenceScore,
            partition_criteria: encodedPartitionCriteria,
            deactivate_excluded_contacts: effectiveDeactivateExcludedContacts,
            revision: nextRevision,
            client_portal_entra_provisioning_mode: portalFields.clientPortalEntraProvisioningMode,
            client_portal_entitlement_group_id: portalFields.clientPortalEntitlementGroupId,
            client_portal_entitlement_membership_mode:
              portalFields.clientPortalEntitlementMembershipMode,
            client_portal_default_role_name: portalFields.clientPortalDefaultRoleName,
            client_portal_workflow_target: portalFields.clientPortalWorkflowTarget,
            client_portal_workflow_config: portalFields.clientPortalWorkflowConfig,
            is_active: true,
            decided_by: params.userId,
            decided_at: now,
            created_at: now,
            updated_at: now,
          });
        }

        if (mappingState === 'mapped' && clientId) {
          await db.table('clients')
            .where({
              client_id: clientId,
            })
            .update({
              entra_tenant_id: managedTenant.entra_tenant_id,
              entra_primary_domain: managedTenant.primary_domain || null,
              updated_at: now,
            });
        }

        persistedMappings.push({
          mappingId: persistedMappingId,
          managedTenantId,
          clientId,
          mappingState,
          revision: nextRevision,
        });
        confirmedMappings += 1;
      }
    }
  });

  return { confirmedMappings, mappings: persistedMappings };
}

export async function confirmEntraMappings(
  params: ConfirmEntraMappingsParams
): Promise<ConfirmEntraMappingsResult> {
  return runWithTenant(params.tenant, async () => {
    const { knex } = await createTenantKnex();
    return confirmEntraMappingsWithDb(knex, params);
  });
}
