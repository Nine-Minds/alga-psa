import { isEntraOperatorError } from '@ee/lib/integrations/entra/entraOperatorError';
import { badRequest, conflict, dynamic, ok, parseJsonBody, runtime } from '../../_responses';
import { requireEntraAccess } from '../../_guards';
import {
  runEntraPreflight,
  type EntraProposedPreflightMappingInput,
} from '@ee/lib/integrations/entra/sync/preflightService';
import { isEntraSharedDirectoryWritesEnabled } from '@ee/lib/integrations/entra/mapping/sharedDirectoryCapability';
import { isEntraMappingValidationError } from '@ee/lib/integrations/entra/mapping/validation';
import { entraRouteErrorMessage } from '../../_errors';
import {
  parseEntraUserFilterConfig,
  validateEntraUserFilterConfig,
} from '@ee/lib/integrations/entra/sync/userFilterConfig';

export { dynamic, runtime };

function normalizeProposedMappings(
  raw: unknown
): EntraProposedPreflightMappingInput[] | null {
  if (raw === undefined || raw === null) {
    return null;
  }
  if (!Array.isArray(raw)) {
    return null;
  }
  return raw.map((item) => {
    const row = (item && typeof item === 'object' ? item : {}) as Record<string, unknown>;
    return {
      mappingId:
        typeof row.mappingId === 'string'
          ? row.mappingId
          : row.mappingId === null
            ? null
            : undefined,
      clientId: String(row.clientId || row.client_id || ''),
      partitionCriteria:
        row.partitionCriteria === undefined
          ? undefined
          : (row.partitionCriteria as EntraProposedPreflightMappingInput['partitionCriteria']),
      deactivateExcludedContacts:
        row.deactivateExcludedContacts === undefined
          ? undefined
          : (row.deactivateExcludedContacts as boolean | null),
      clientPortalEntraProvisioningMode:
        row.clientPortalEntraProvisioningMode === undefined
          ? undefined
          : (row.clientPortalEntraProvisioningMode as EntraProposedPreflightMappingInput['clientPortalEntraProvisioningMode']),
      clientPortalEntitlementGroupId:
        row.clientPortalEntitlementGroupId === undefined
          ? undefined
          : row.clientPortalEntitlementGroupId === null
            ? null
            : String(row.clientPortalEntitlementGroupId),
      clientPortalEntitlementMembershipMode:
        row.clientPortalEntitlementMembershipMode === undefined
          ? undefined
          : (row.clientPortalEntitlementMembershipMode as EntraProposedPreflightMappingInput['clientPortalEntitlementMembershipMode']),
      clientPortalDefaultRoleName:
        row.clientPortalDefaultRoleName === undefined
          ? undefined
          : row.clientPortalDefaultRoleName === null
            ? null
            : String(row.clientPortalDefaultRoleName),
      clientPortalWorkflowTarget:
        row.clientPortalWorkflowTarget === undefined
          ? undefined
          : row.clientPortalWorkflowTarget === null
            ? null
            : String(row.clientPortalWorkflowTarget),
      clientPortalWorkflowConfig:
        row.clientPortalWorkflowConfig === undefined
          ? undefined
          : (row.clientPortalWorkflowConfig as Record<string, unknown> | null),
    };
  });
}

export async function POST(request: Request): Promise<Response> {
  // A preflight reads the directory and writes only its own audit row, but it
  // is still an operator action against the integration, so it takes the same
  // update gate as running a sync.
  const accessGate = await requireEntraAccess('update');
  if (accessGate instanceof Response) {
    return accessGate;
  }

  const body = await parseJsonBody(request);
  const managedTenantId = typeof body.managedTenantId === 'string' ? body.managedTenantId.trim() : '';
  const clientId = typeof body.clientId === 'string' ? body.clientId.trim() : '';

  if (body.proposedMappings !== undefined && body.proposedMappings !== null && !Array.isArray(body.proposedMappings)) {
    return badRequest('proposedMappings must be an array.');
  }

  const proposedMappings = normalizeProposedMappings(body.proposedMappings);

  if (!managedTenantId && !clientId) {
    return badRequest('preflight requires managedTenantId or clientId');
  }

  const sampleLimit =
    typeof body.sampleLimit === 'number' && Number.isFinite(body.sampleLimit)
      ? Math.min(Math.max(Math.trunc(body.sampleLimit), 1), 100)
      : undefined;

  try {
    const fieldSyncConfigOverride =
      body.fieldSyncConfig && typeof body.fieldSyncConfig === 'object' && !Array.isArray(body.fieldSyncConfig)
        ? (body.fieldSyncConfig as Record<string, unknown>)
        : null;
    const userFilterConfigOverride = body.userFilterConfig
      ? validateEntraUserFilterConfig(body.userFilterConfig).config
      : null;
    if (body.userFilterConfig && !userFilterConfigOverride) return badRequest('Invalid user filter configuration.');

    const result = await runEntraPreflight({
      tenantId: accessGate.tenantId,
      managedTenantId: managedTenantId || null,
      clientId: clientId || null,
      userId: accessGate.userId,
      sampleLimit,
      fieldSyncConfigOverride,
      userFilterConfigOverride: userFilterConfigOverride ? parseEntraUserFilterConfig(userFilterConfigOverride) : null,
      proposedMappings,
      allowSharedDirectoryWrites: isEntraSharedDirectoryWritesEnabled(),
    });

    return ok(result);
  } catch (error: unknown) {
    if (isEntraMappingValidationError(error)) {
      if (error.code === 'SHARED_DIRECTORY_WRITES_DISABLED') {
        return conflict(error.message, error.code);
      }
      return badRequest(error.message);
    }

    if (isEntraOperatorError(error) && error.code === 'mapping-missing') {
      return badRequest(error.message);
    }

    return new Response(
      JSON.stringify({
        success: false,
        error: entraRouteErrorMessage(error, 'Entra preflight failed.', {
          tenantId: accessGate.tenantId,
          route: '/api/integrations/entra/sync/preflight',
        }),
      }),
      {
        status: 502,
        headers: { 'content-type': 'application/json' },
      }
    );
  }
}
