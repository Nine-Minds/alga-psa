import type { EntraMappingPartitionCriteria } from '../../../../interfaces/entra.interfaces';
import type { ConfirmEntraMappingInput } from './confirmMappingsService';

export interface EntraMappingConflict {
  managedTenantId: string;
  clientIds: string[];
  message: string;
}

export class EntraMappingValidationError extends Error {
  public readonly status = 400;
  public readonly code: string;

  constructor(message: string, code = 'INVALID_MAPPING') {
    super(message);
    this.name = 'EntraMappingValidationError';
    this.code = code;
  }
}

export class EntraMappingConflictError extends Error {
  public readonly status = 409;
  public readonly code: string;

  constructor(message: string, code = 'MAPPING_CONFLICT') {
    super(message);
    this.name = 'EntraMappingConflictError';
    this.code = code;
  }
}

export class EntraMappingRevisionConflictError extends EntraMappingConflictError {
  constructor(message = 'Mapping was modified by another request. Reload and try again.') {
    super(message, 'STALE_REVISION');
    this.name = 'EntraMappingRevisionConflictError';
  }
}

export function isEntraMappingValidationError(
  error: unknown
): error is EntraMappingValidationError {
  return error instanceof EntraMappingValidationError;
}

export function isEntraMappingConflictError(
  error: unknown
): error is EntraMappingConflictError {
  return error instanceof EntraMappingConflictError;
}

/**
 * Returns true when partition criteria contains at least one positive ownership
 * selector (`groupIds`, `emailDomains`, or `upnSuffixes`). Narrowing-only fields
 * (`departments` and `companyNames`) never satisfy the positive selector rule on
 * their own.
 */
export function hasPositivePartitionSelector(
  criteria: EntraMappingPartitionCriteria | null | undefined
): boolean {
  if (!criteria) {
    return false;
  }
  return (
    criteria.groupIds.length > 0 ||
    criteria.emailDomains.length > 0 ||
    criteria.upnSuffixes.length > 0
  );
}

export function findManagedTenantAssignmentConflicts(
  mappings: ConfirmEntraMappingInput[]
): EntraMappingConflict[] {
  const clientIdsByManagedTenant = new Map<string, Set<string>>();

  for (const mapping of mappings) {
    const managedTenantId = String(mapping.managedTenantId || '').trim();
    const clientId = mapping.clientId ? String(mapping.clientId).trim() : '';

    if (!managedTenantId || !clientId) {
      continue;
    }

    if (!clientIdsByManagedTenant.has(managedTenantId)) {
      clientIdsByManagedTenant.set(managedTenantId, new Set<string>());
    }

    clientIdsByManagedTenant.get(managedTenantId)?.add(clientId);
  }

  const conflicts: EntraMappingConflict[] = [];
  for (const [managedTenantId, clientIdsSet] of clientIdsByManagedTenant.entries()) {
    const clientIds = Array.from(clientIdsSet.values());
    if (clientIds.length > 1) {
      conflicts.push({
        managedTenantId,
        clientIds,
        message:
          `Managed tenant ${managedTenantId} is assigned to multiple clients in one request: ` +
          `${clientIds.join(', ')}`,
      });
    }
  }

  return conflicts;
}
