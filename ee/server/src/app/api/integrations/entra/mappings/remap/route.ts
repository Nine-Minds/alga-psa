import { badRequest, conflict, dynamic, ok, parseJsonBody, runtime } from '../../_responses';
import { requireEntraAccess } from '../../_guards';
import { entraRouteErrorMessage } from '../../_errors';
import { confirmEntraMappings } from '@ee/lib/integrations/entra/mapping/confirmMappingsService';
import {
  isEntraMappingConflictError,
  isEntraMappingValidationError,
} from '@ee/lib/integrations/entra/mapping/validation';

export { dynamic, runtime };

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
