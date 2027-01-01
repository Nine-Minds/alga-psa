import { badRequest, conflict, dynamic, ok, parseJsonBody, runtime } from '../../_responses';
import { requireEntraAccess } from '../../_guards';
import { entraRouteErrorMessage } from '../../_errors';
import { createTenantKnex, runWithTenant } from '@ee/lib/db';
import { tenantDb } from '@alga-psa/db';
import { getActiveEntraPartnerConnection } from '@ee/lib/integrations/entra/connectionRepository';
import { getEntraProviderAdapter } from '@ee/lib/integrations/entra/providers';
import type { EntraProviderAdapter } from '@ee/lib/integrations/entra/providers/types';
import { normalizeSnapshotId } from '@ee/lib/integrations/entra/snapshot/helpers';
import {
  confirmEntraMappings,
  type EntraEntitlementMembershipMode,
  type EntraPortalProvisioningMode,
} from '@ee/lib/integrations/entra/mapping/confirmMappingsService';
import {
  remapEntraMapping,
  type EntraRemapLinkReconciliation,
} from '@ee/lib/integrations/entra/mapping/mappingLifecycleCommands';
import { isEntraSharedDirectoryWritesEnabled } from '@ee/lib/integrations/entra/mapping/sharedDirectoryCapability';
import {
  EntraMappingValidationError,
  isEntraMappingConflictError,
  isEntraMappingReconciliationRequiredError,
  isEntraMappingTransferAmbiguousError,
  isEntraMappingValidationError,
} from '@ee/lib/integrations/entra/mapping/validation';
import { isEntraContactLinkGuardError } from '@ee/lib/integrations/entra/sync/transitionCommitGuards';
import type { EntraMappingPartitionCriteriaInput } from '@ee/interfaces/entra.interfaces';

export { dynamic, runtime };

function hasOwn(record: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(record, key);
}

function readOptionalField<T>(raw: Record<string, unknown>, ...keys: string[]): T | undefined {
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
  const managedTenantId =
    typeof body.managedTenantId === 'string' ? body.managedTenantId.trim() : '';
  const targetClientId =
    typeof body.targetClientId === 'string' ? body.targetClientId.trim() : '';
  const mappingId =
    typeof body.mappingId === 'string'
      ? body.mappingId.trim()
      : typeof body.mapping_id === 'string'
        ? body.mapping_id.trim()
        : '';

  if (mappingId) {
    if (!targetClientId) {
      return badRequest('targetClientId is required.');
    }

    const rawExpectedRevision = readOptionalField<unknown>(
      body,
      'expectedRevision',
      'expected_revision',
      'revision'
    );
    const rawPartitionCriteria = readOptionalField<unknown>(
      body,
      'partitionCriteria',
      'partition_criteria'
    );
    const rawDeactivateExcluded = readOptionalField<unknown>(
      body,
      'deactivateExcludedContacts',
      'deactivate_excluded_contacts'
    );
    const rawProvisioningMode = readOptionalField<unknown>(
      body,
      'clientPortalEntraProvisioningMode',
      'client_portal_entra_provisioning_mode'
    );
    const rawEntitlementGroupId = readOptionalField<unknown>(
      body,
      'clientPortalEntitlementGroupId',
      'client_portal_entitlement_group_id'
    );
    const rawMembershipMode = readOptionalField<unknown>(
      body,
      'clientPortalEntitlementMembershipMode',
      'client_portal_entitlement_membership_mode'
    );
    const rawDefaultRoleName = readOptionalField<unknown>(
      body,
      'clientPortalDefaultRoleName',
      'client_portal_default_role_name'
    );
    const rawWorkflowTarget = readOptionalField<unknown>(
      body,
      'clientPortalWorkflowTarget',
      'client_portal_workflow_target'
    );
    const rawWorkflowConfig = readOptionalField<unknown>(
      body,
      'clientPortalWorkflowConfig',
      'client_portal_workflow_config'
    );

    const normalizedDefaultRoleName =
      rawDefaultRoleName === undefined
        ? undefined
        : rawDefaultRoleName === null
          ? null
          : typeof rawDefaultRoleName === 'string'
            ? rawDefaultRoleName.trim() || null
            : String(rawDefaultRoleName);

    if (normalizedDefaultRoleName) {
      const roleRows = await runWithTenant(accessGate.tenantId, async () => {
        const { knex } = await createTenantKnex();
        return tenantDb(knex, accessGate.tenantId)
          .table('roles')
          .where({ client: true })
          .select(['role_name']);
      });
      const knownRoleNames = new Set(
        roleRows.map((row: { role_name?: string }) => String(row.role_name || '').toLowerCase())
      );
      if (!knownRoleNames.has(normalizedDefaultRoleName.toLowerCase())) {
        return badRequest(
          `Client portal default role "${normalizedDefaultRoleName}" must be an existing client portal role.`
        );
      }
    }

    let cachedProvider: EntraProviderAdapter | null = null;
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
      const result = await remapEntraMapping({
        tenant: accessGate.tenantId,
        userId: accessGate.userId,
        mappingId,
        managedTenantId: managedTenantId || null,
        targetClientId,
        expectedRevision:
          rawExpectedRevision === undefined
            ? undefined
            : (rawExpectedRevision as number | null),
        partitionCriteria:
          rawPartitionCriteria === undefined
            ? undefined
            : (rawPartitionCriteria as EntraMappingPartitionCriteriaInput | null),
        deactivateExcludedContacts:
          rawDeactivateExcluded === undefined
            ? undefined
            : (rawDeactivateExcluded as boolean | null),
        clientPortalEntraProvisioningMode:
          rawProvisioningMode === undefined
            ? undefined
            : (rawProvisioningMode as EntraPortalProvisioningMode),
        clientPortalEntitlementGroupId:
          rawEntitlementGroupId === undefined
            ? undefined
            : rawEntitlementGroupId === null
              ? null
              : String(rawEntitlementGroupId),
        clientPortalEntitlementMembershipMode:
          rawMembershipMode === undefined
            ? undefined
            : (rawMembershipMode as EntraEntitlementMembershipMode),
        clientPortalDefaultRoleName: normalizedDefaultRoleName,
        clientPortalWorkflowTarget:
          rawWorkflowTarget === undefined
            ? undefined
            : rawWorkflowTarget === null
              ? null
              : String(rawWorkflowTarget),
        clientPortalWorkflowConfig:
          rawWorkflowConfig === undefined
            ? undefined
            : (rawWorkflowConfig as Record<string, unknown> | null),
        linkReconciliation:
          body.linkReconciliation === undefined
            ? undefined
            : (body.linkReconciliation as EntraRemapLinkReconciliation | null),
        allowSharedDirectoryWrites: isEntraSharedDirectoryWritesEnabled(),
        validateDirectoryGroups: async ({
          tenant,
          entraTenantId,
          partitionGroupIds,
          entitlementGroupIds,
        }) => {
          const provider = await resolveProvider();

          if (partitionGroupIds.length > 0) {
            const groups = provider.listDirectoryGroupsForTenant
              ? await provider.listDirectoryGroupsForTenant({
                  tenant,
                  managedTenantId: entraTenantId,
                })
              : await provider.listSecurityGroupsForTenant({
                  tenant,
                  managedTenantId: entraTenantId,
                });
            const knownIds = new Set(
              groups
                .map((group) => normalizeSnapshotId(String(group.id)))
                .filter((id): id is string => Boolean(id))
            );
            for (const groupId of partitionGroupIds) {
              const normalized = normalizeSnapshotId(groupId);
              if (!normalized || !knownIds.has(normalized)) {
                throw new EntraMappingValidationError(
                  'Selected partition group must belong to the managed Entra tenant.',
                  'INVALID_PARTITION_GROUP'
                );
              }
            }
          }

          if (entitlementGroupIds.length > 0) {
            const groups = await provider.listSecurityGroupsForTenant({
              tenant,
              managedTenantId: entraTenantId,
            });
            const knownSecurityIds = new Set(
              groups
                .map((group) => normalizeSnapshotId(String(group.id)))
                .filter((id): id is string => Boolean(id))
            );
            for (const entitlementGroupId of entitlementGroupIds) {
              const normalized = normalizeSnapshotId(entitlementGroupId);
              if (!normalized || !knownSecurityIds.has(normalized)) {
                throw new EntraMappingValidationError(
                  'Selected entitlement group must belong to the managed Entra tenant.',
                  'INVALID_ENTITLEMENT_GROUP'
                );
              }
            }
          }
        },
        resolveDestinationPortalEntitlement: async ({
          tenant,
          entraTenantId,
          entitlementGroupId,
          membershipMode,
        }) => {
          const provider = await resolveProvider();
          return provider.listSecurityGroupMemberIds({
            tenant,
            managedTenantId: entraTenantId,
            groupId: entitlementGroupId,
            membershipMode,
          });
        },
      });

      return ok(result);
    } catch (error: unknown) {
      if (isEntraMappingReconciliationRequiredError(error)) {
        return conflict(error.message, error.code, {
          mappingId: error.mappingId,
          managedTenantId: error.managedTenantId,
          clientId: error.clientId,
          affectedLinkCount: error.affectedLinkCount,
          affectedLinks: error.affectedLinks,
        });
      }
      if (isEntraMappingTransferAmbiguousError(error)) {
        return conflict(error.message, error.code, {
          mappingId: error.mappingId,
          managedTenantId: error.managedTenantId,
          sourceClientId: error.sourceClientId,
          targetClientId: error.targetClientId,
          ambiguousCount: error.ambiguousCount,
          ambiguousLinks: error.ambiguousLinks,
        });
      }
      if (isEntraMappingConflictError(error)) {
        return conflict(error.message, error.code);
      }
      if (isEntraContactLinkGuardError(error) && error.code === 'PENDING_RECONCILIATION') {
        return conflict(error.message, error.code);
      }
      if (isEntraMappingValidationError(error)) {
        if (error.code === 'SHARED_DIRECTORY_WRITES_DISABLED') {
          return conflict(error.message, error.code);
        }
        return badRequest(error.message);
      }
      return badRequest(
        entraRouteErrorMessage(error, 'Failed to remap Entra tenant mapping.', {
          tenantId: accessGate.tenantId,
          route: '/api/integrations/entra/mappings/remap',
        })
      );
    }
  }

  if (!managedTenantId) {
    return badRequest('managedTenantId is required.');
  }

  if (!targetClientId) {
    return badRequest('targetClientId is required.');
  }

  try {
    const result = await confirmEntraMappings({
      tenant: accessGate.tenantId,
      userId: accessGate.userId,
      mappings: [
        {
          managedTenantId,
          clientId: targetClientId,
          mappingState: 'mapped',
        },
      ],
    });

    return ok({
      managedTenantId,
      targetClientId,
      status: 'remapped',
      confirmedMappings: result.confirmedMappings,
    });
  } catch (error: unknown) {
    if (isEntraMappingConflictError(error)) {
      return conflict(error.message, error.code);
    }
    if (isEntraMappingValidationError(error)) {
      if (error.code === 'SHARED_DIRECTORY_WRITES_DISABLED') {
        return conflict(error.message, error.code);
      }
      return badRequest(error.message);
    }
    return badRequest(
      entraRouteErrorMessage(error, 'Failed to remap Entra tenant mapping.', {
        tenantId: accessGate.tenantId,
        route: '/api/integrations/entra/mappings/remap',
      })
    );
  }
}
