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

export interface EntraMappingAffectedLink {
  linkId: string;
  contactNameId: string;
  clientId: string;
  entraTenantId: string;
  entraObjectId: string;
  fullName: string | null;
  email: string | null;
  linkStatus: string;
}

export class EntraMappingRevisionConflictError extends EntraMappingConflictError {
  constructor(message = 'Mapping was modified by another request. Reload and try again.') {
    super(message, 'STALE_REVISION');
    this.name = 'EntraMappingRevisionConflictError';
  }
}

export class EntraMappingReconciliationRequiredError extends EntraMappingConflictError {
  public readonly mappingId: string;
  public readonly managedTenantId: string;
  public readonly clientId: string;
  public readonly affectedLinkCount: number;
  public readonly affectedLinks: EntraMappingAffectedLink[];

  constructor(params: {
    mappingId: string;
    managedTenantId: string;
    clientId: string;
    affectedLinks: EntraMappingAffectedLink[];
    message?: string;
  }) {
    const count = params.affectedLinks.length;
    super(
      params.message ??
        `Mapping "${params.mappingId}" has ${count} active Entra contact link${count === 1 ? '' : 's'}. ` +
          'Specify an explicit linkReconciliation strategy before removing or retargeting this mapping.',
      'ORPHANED_LINKS_RECONCILIATION_REQUIRED'
    );
    this.name = 'EntraMappingReconciliationRequiredError';
    this.mappingId = params.mappingId;
    this.managedTenantId = params.managedTenantId;
    this.clientId = params.clientId;
    this.affectedLinkCount = count;
    this.affectedLinks = params.affectedLinks;
  }
}

export interface EntraMappingAmbiguousTransferCandidate {
  contactNameId: string;
  clientId: string | null;
  email: string | null;
  fullName: string | null;
  isInactive: boolean;
}

export interface EntraMappingAmbiguousTransferItem {
  linkId: string;
  contactNameId: string;
  entraTenantId: string;
  entraObjectId: string;
  fullName: string | null;
  email: string | null;
  candidates: EntraMappingAmbiguousTransferCandidate[];
}

export class EntraMappingTransferAmbiguousError extends EntraMappingConflictError {
  public readonly mappingId: string;
  public readonly managedTenantId: string;
  public readonly sourceClientId: string;
  public readonly targetClientId: string;
  public readonly ambiguousCount: number;
  public readonly ambiguousLinks: EntraMappingAmbiguousTransferItem[];

  constructor(params: {
    mappingId: string;
    managedTenantId: string;
    sourceClientId: string;
    targetClientId: string;
    ambiguousLinks: EntraMappingAmbiguousTransferItem[];
    message?: string;
  }) {
    const count = params.ambiguousLinks.length;
    super(
      params.message ??
        `Cannot remap mapping "${params.mappingId}" with transfer_to_target because ${count} Entra contact link${count === 1 ? '' : 's'} matched multiple local contacts in target client "${params.targetClientId}". Resolve the duplicate target contacts or choose an exclusion linkReconciliation strategy.`,
      'REMAP_TRANSFER_AMBIGUOUS_DESTINATION'
    );
    this.name = 'EntraMappingTransferAmbiguousError';
    this.mappingId = params.mappingId;
    this.managedTenantId = params.managedTenantId;
    this.sourceClientId = params.sourceClientId;
    this.targetClientId = params.targetClientId;
    this.ambiguousCount = count;
    this.ambiguousLinks = params.ambiguousLinks;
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

export function isEntraMappingReconciliationRequiredError(
  error: unknown
): error is EntraMappingReconciliationRequiredError {
  return error instanceof EntraMappingReconciliationRequiredError;
}

export function isEntraMappingTransferAmbiguousError(
  error: unknown
): error is EntraMappingTransferAmbiguousError {
  return error instanceof EntraMappingTransferAmbiguousError;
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
