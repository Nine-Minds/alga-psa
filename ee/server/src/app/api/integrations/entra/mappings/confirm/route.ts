import { badRequest, conflict, dynamic, ok, parseJsonBody, runtime } from '../../_responses';
import { requireEntraAccess } from '../../_guards';
import { entraRouteErrorMessage } from '../../_errors';
import {
  confirmEntraMappings,
  type ConfirmEntraMappingInput,
} from '@ee/lib/integrations/entra/mapping/confirmMappingsService';
import { isEntraSharedDirectoryWritesEnabled } from '@ee/lib/integrations/entra/mapping/sharedDirectoryCapability';
import {
  EntraMappingValidationError,
  findManagedTenantAssignmentConflicts,
  isEntraMappingConflictError,
  isEntraMappingValidationError,
} from '@ee/lib/integrations/entra/mapping/validation';
import { normalizeSnapshotId } from '@ee/lib/integrations/entra/snapshot/helpers';
import { createTenantKnex, runWithTenant } from '@ee/lib/db';
import { tenantDb } from '@alga-psa/db';
import { getActiveEntraPartnerConnection } from '@ee/lib/integrations/entra/connectionRepository';
import { getEntraProviderAdapter } from '@ee/lib/integrations/entra/providers';
import type { EntraProviderAdapter } from '@ee/lib/integrations/entra/providers/types';
import { hasPermission } from '@alga-psa/auth/rbac';

export { dynamic, runtime };

function hasOwn(record: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(record, key);
}

function readOptionalTriStateBoolean(
  raw: Record<string, unknown>,
  camelKey: string,
  snakeKey: string
): boolean | null | undefined {
  if (hasOwn(raw, camelKey)) {
    return raw[camelKey] as boolean | null | undefined;
  }
  if (hasOwn(raw, snakeKey)) {
    return raw[snakeKey] as boolean | null | undefined;
  }
  return undefined;
}

function readOptionalField<T>(
  raw: Record<string, unknown>,
  ...keys: string[]
): T | undefined {
  for (const key of keys) {
    if (hasOwn(raw, key)) {
      return raw[key] as T;
    }
  }
  return undefined;
}

export async function POST(request: Request): Promise<Response> {
  const accessGate = await requireEntraAccess('update');
  if (accessGate instanceof Response) {
    return accessGate;
  }

  const body = await parseJsonBody(request);
  const mappings = Array.isArray(body.mappings) ? body.mappings : null;

  if (!mappings) {
    return badRequest('mappings must be an array');
  }

  const normalizedMappings: ConfirmEntraMappingInput[] = mappings.map((mapping) => {
    const raw = (mapping && typeof mapping === 'object' ? mapping : {}) as Record<string, unknown>;
    const rawMappingId = readOptionalField<unknown>(raw, 'mappingId', 'mapping_id');
    const rawMappingState = readOptionalField<unknown>(raw, 'mappingState', 'mapping_state');
    const rawPartitionCriteria = readOptionalField<unknown>(
      raw,
      'partitionCriteria',
      'partition_criteria'
    );
    const rawExpectedRevision = readOptionalField<unknown>(
      raw,
      'expectedRevision',
      'expected_revision',
      'revision'
    );
    const rawDeactivateExcluded = readOptionalTriStateBoolean(
      raw,
      'deactivateExcludedContacts',
      'deactivate_excluded_contacts'
    );

    return {
      mappingId:
        rawMappingId === undefined
          ? undefined
          : rawMappingId === null
            ? null
            : typeof rawMappingId === 'string'
              ? rawMappingId
              : String(rawMappingId),
      managedTenantId: String(raw.managedTenantId || raw.managed_tenant_id || ''),
      clientId:
        raw.clientId === null || raw.client_id === null
          ? null
          : String(raw.clientId || raw.client_id || ''),
      mappingState:
        typeof rawMappingState === 'string'
          ? (rawMappingState as ConfirmEntraMappingInput['mappingState'])
          : undefined,
      confidenceScore:
        typeof raw.confidenceScore === 'number'
          ? raw.confidenceScore
          : typeof raw.confidence_score === 'number'
            ? raw.confidence_score
            : null,
      partitionCriteria:
        rawPartitionCriteria === undefined
          ? undefined
          : (rawPartitionCriteria as ConfirmEntraMappingInput['partitionCriteria']),
      deactivateExcludedContacts: rawDeactivateExcluded,
      expectedRevision:
        rawExpectedRevision === undefined
          ? undefined
          : (rawExpectedRevision as number | null),
      clientPortalEntraProvisioningMode:
        typeof raw.clientPortalEntraProvisioningMode === 'string'
          ? (raw.clientPortalEntraProvisioningMode as ConfirmEntraMappingInput['clientPortalEntraProvisioningMode'])
          : typeof raw.client_portal_entra_provisioning_mode === 'string'
            ? (raw.client_portal_entra_provisioning_mode as ConfirmEntraMappingInput['clientPortalEntraProvisioningMode'])
            : undefined,
      clientPortalEntitlementGroupId:
        raw.clientPortalEntitlementGroupId === null || raw.client_portal_entitlement_group_id === null
          ? null
          : typeof raw.clientPortalEntitlementGroupId === 'string'
            ? raw.clientPortalEntitlementGroupId
            : typeof raw.client_portal_entitlement_group_id === 'string'
              ? raw.client_portal_entitlement_group_id
              : undefined,
      clientPortalEntitlementMembershipMode:
        raw.clientPortalEntitlementMembershipMode === 'transitive'
          ? 'transitive'
          : raw.client_portal_entitlement_membership_mode === 'transitive'
            ? 'transitive'
            : undefined,
      clientPortalDefaultRoleName:
        raw.clientPortalDefaultRoleName === null || raw.client_portal_default_role_name === null
          ? null
          : typeof raw.clientPortalDefaultRoleName === 'string'
            ? raw.clientPortalDefaultRoleName
            : typeof raw.client_portal_default_role_name === 'string'
              ? raw.client_portal_default_role_name
              : undefined,
      clientPortalWorkflowTarget:
        raw.clientPortalWorkflowTarget === null || raw.client_portal_workflow_target === null
          ? null
          : typeof raw.clientPortalWorkflowTarget === 'string'
            ? raw.clientPortalWorkflowTarget
            : typeof raw.client_portal_workflow_target === 'string'
              ? raw.client_portal_workflow_target
              : undefined,
      clientPortalWorkflowConfig:
        raw.clientPortalWorkflowConfig === null || raw.client_portal_workflow_config === null
          ? null
          : raw.clientPortalWorkflowConfig &&
              typeof raw.clientPortalWorkflowConfig === 'object' &&
              !Array.isArray(raw.clientPortalWorkflowConfig)
            ? (raw.clientPortalWorkflowConfig as Record<string, unknown>)
            : raw.client_portal_workflow_config &&
                typeof raw.client_portal_workflow_config === 'object' &&
                !Array.isArray(raw.client_portal_workflow_config)
              ? (raw.client_portal_workflow_config as Record<string, unknown>)
              : undefined,
    };
  });

  const sharedDirectoryWritesEnabled = isEntraSharedDirectoryWritesEnabled();
  if (!sharedDirectoryWritesEnabled) {
    const conflicts = findManagedTenantAssignmentConflicts(normalizedMappings);
    if (conflicts.length > 0) {
      return badRequest(conflicts[0].message);
    }
  }

  const invalidMappedDecision = normalizedMappings.find(
    (mapping) => mapping.mappingState === 'mapped' && !mapping.clientId
  );
  if (invalidMappedDecision) {
    return badRequest('A mapped Entra tenant decision requires a client ID.');
  }

  if (normalizedMappings.some((mapping) => mapping.mappingState === 'create_new')) {
    const canCreateClient = await hasPermission(accessGate.user, 'client', 'create');
    if (!canCreateClient) {
      return Response.json(
        { success: false, error: 'Forbidden: insufficient permissions to create clients' },
        { status: 403 }
      );
    }
  }

  const defaultRoleNames = Array.from(
    new Set(
      normalizedMappings
        .map((mapping) => mapping.clientPortalDefaultRoleName?.trim())
        .filter((roleName): roleName is string => Boolean(roleName))
    )
  );
  if (defaultRoleNames.length > 0) {
    const roleRows = await runWithTenant(accessGate.tenantId, async () => {
      const { knex } = await createTenantKnex();
      return tenantDb(knex, accessGate.tenantId).table('roles')
        .where({ client: true })
        .select(['role_name']);
    });
    const knownRoleNames = new Set(
      roleRows.map((row: { role_name?: string }) => String(row.role_name || '').toLowerCase())
    );
    const missingRoleName = defaultRoleNames.find(
      (roleName) => !knownRoleNames.has(roleName.toLowerCase())
    );
    if (missingRoleName) {
      return badRequest(
        `Client portal default role "${missingRoleName}" must be an existing client portal role.`
      );
    }
  }

  let cachedProvider: EntraProviderAdapter | null = null;
  const securityGroupsByManagedTenant = new Map<string, Set<string>>();
  const directoryGroupsByManagedTenant = new Map<string, Set<string>>();

  const resolveProvider = async (): Promise<EntraProviderAdapter> => {
    if (cachedProvider) {
      return cachedProvider;
    }
    const activeConnection = await getActiveEntraPartnerConnection(accessGate.tenantId);
    if (!activeConnection) {
      throw new EntraMappingValidationError(
        'No active Entra connection exists for this tenant.',
        'NO_ACTIVE_CONNECTION'
      );
    }
    cachedProvider = getEntraProviderAdapter(activeConnection.connection_type);
    return cachedProvider;
  };

  try {
    const result = await confirmEntraMappings({
      tenant: accessGate.tenantId,
      userId: accessGate.userId,
      mappings: normalizedMappings,
      allowSharedDirectoryWrites: sharedDirectoryWritesEnabled,
      validateDirectoryGroups: async ({
        tenant,
        managedTenantId,
        entraTenantId,
        partitionGroupIds,
        entitlementGroupIds,
      }) => {
        const provider = await resolveProvider();

        if (partitionGroupIds.length > 0) {
          let knownDirectoryGroupIds = directoryGroupsByManagedTenant.get(managedTenantId);
          if (!knownDirectoryGroupIds) {
            const groups = provider.listDirectoryGroupsForTenant
              ? await provider.listDirectoryGroupsForTenant({
                  tenant,
                  managedTenantId: entraTenantId,
                })
              : await provider.listSecurityGroupsForTenant({
                  tenant,
                  managedTenantId: entraTenantId,
                });
            knownDirectoryGroupIds = new Set(
              groups
                .map((group) => normalizeSnapshotId(String(group.id)))
                .filter((id): id is string => Boolean(id))
            );
            directoryGroupsByManagedTenant.set(managedTenantId, knownDirectoryGroupIds);
          }

          for (const groupId of partitionGroupIds) {
            const normalized = normalizeSnapshotId(groupId);
            if (!normalized || !knownDirectoryGroupIds.has(normalized)) {
              throw new EntraMappingValidationError(
                'Selected partition group must belong to the managed Entra tenant.',
                'INVALID_PARTITION_GROUP'
              );
            }
          }
        }

        if (entitlementGroupIds.length > 0) {
          let knownSecurityGroupIds = securityGroupsByManagedTenant.get(managedTenantId);
          if (!knownSecurityGroupIds) {
            const groups = await provider.listSecurityGroupsForTenant({
              tenant,
              managedTenantId: entraTenantId,
            });
            knownSecurityGroupIds = new Set(
              groups
                .map((group) => normalizeSnapshotId(String(group.id)))
                .filter((id): id is string => Boolean(id))
            );
            securityGroupsByManagedTenant.set(managedTenantId, knownSecurityGroupIds);
          }

          for (const entitlementGroupId of entitlementGroupIds) {
            const normalized = normalizeSnapshotId(entitlementGroupId);
            if (!normalized || !knownSecurityGroupIds.has(normalized)) {
              throw new EntraMappingValidationError(
                'Selected entitlement group must belong to the managed Entra tenant.',
                'INVALID_ENTITLEMENT_GROUP'
              );
            }
          }
        }
      },
    });

    return ok(result);
  } catch (error: unknown) {
    if (isEntraMappingConflictError(error)) {
      return conflict(error.message, error.code);
    }
    if (isEntraMappingValidationError(error)) {
      return badRequest(error.message);
    }
    return badRequest(
      entraRouteErrorMessage(error, 'Failed to save Entra tenant mappings.')
    );
  }
}
