import { describe, expect, it } from 'vitest';

import {
  EntraMappingConflictError,
  EntraMappingReconciliationRequiredError,
  EntraMappingRevisionConflictError,
  EntraMappingTransferAmbiguousError,
  EntraMappingValidationError,
  hasPositivePartitionSelector,
  isEntraMappingConflictError,
  isEntraMappingReconciliationRequiredError,
  isEntraMappingTransferAmbiguousError,
  isEntraMappingValidationError,
} from '@ee/lib/integrations/entra/mapping/validation';

describe('Entra mapping validation helpers', () => {
  it('requires at least one positive ownership selector (groupIds, emailDomains, or upnSuffixes)', () => {
    expect(hasPositivePartitionSelector(null)).toBe(false);
    expect(hasPositivePartitionSelector(undefined)).toBe(false);
    expect(
      hasPositivePartitionSelector({
        version: 1,
        groupIds: [],
        emailDomains: [],
        upnSuffixes: [],
        departments: ['Finance'],
        companyNames: ['Alpha LLC'],
      })
    ).toBe(false);

    expect(
      hasPositivePartitionSelector({
        version: 1,
        groupIds: ['grp-1'],
        emailDomains: [],
        upnSuffixes: [],
        departments: [],
        companyNames: [],
      })
    ).toBe(true);

    expect(
      hasPositivePartitionSelector({
        version: 1,
        groupIds: [],
        emailDomains: ['alpha.example.test'],
        upnSuffixes: [],
        departments: [],
        companyNames: [],
      })
    ).toBe(true);

    expect(
      hasPositivePartitionSelector({
        version: 1,
        groupIds: [],
        emailDomains: [],
        upnSuffixes: ['upn.example.test'],
        departments: [],
        companyNames: [],
      })
    ).toBe(true);
  });

  it('constructs and identifies Entra mapping validation and conflict errors', () => {
    const validationErr = new EntraMappingValidationError('Invalid selector', 'INVALID_SELECTOR');
    expect(validationErr.status).toBe(400);
    expect(validationErr.code).toBe('INVALID_SELECTOR');
    expect(isEntraMappingValidationError(validationErr)).toBe(true);
    expect(isEntraMappingConflictError(validationErr)).toBe(false);

    const revisionErr = new EntraMappingRevisionConflictError();
    expect(revisionErr).toBeInstanceOf(EntraMappingConflictError);
    expect(revisionErr.status).toBe(409);
    expect(revisionErr.code).toBe('STALE_REVISION');
    expect(isEntraMappingConflictError(revisionErr)).toBe(true);

    const reconErr = new EntraMappingReconciliationRequiredError({
      mappingId: 'map-1',
      managedTenantId: 'mt-1',
      clientId: 'client-1',
      affectedLinks: [],
    });
    expect(reconErr.status).toBe(409);
    expect(reconErr.code).toBe('ORPHANED_LINKS_RECONCILIATION_REQUIRED');
    expect(isEntraMappingReconciliationRequiredError(reconErr)).toBe(true);

    const ambigErr = new EntraMappingTransferAmbiguousError({
      mappingId: 'map-1',
      managedTenantId: 'mt-1',
      sourceClientId: 'client-1',
      targetClientId: 'client-2',
      ambiguousLinks: [],
    });
    expect(ambigErr.status).toBe(409);
    expect(ambigErr.code).toBe('REMAP_TRANSFER_AMBIGUOUS_DESTINATION');
    expect(isEntraMappingTransferAmbiguousError(ambigErr)).toBe(true);
  });
});
