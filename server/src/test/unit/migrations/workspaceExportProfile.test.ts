import { describe, expect, it } from 'vitest';
import { AMP_BILLING_TABLES, AMP_LIMITS } from '@alga-psa/migration-spec';
import {
  CO_MANAGED_EXPORT_PROFILE,
  WorkspaceExportCancelledError,
  WorkspaceExportLimitError,
  tenantOwnerExportProfile,
} from '@/lib/migrations/workspaceExport';

describe('workspace export profiles', () => {
  // The co-managed customer-admin export must keep producing exactly what it
  // produced before exclusions became profile-driven.
  it('keeps the co-managed boundary exactly as it was', () => {
    expect(CO_MANAGED_EXPORT_PROFILE).toEqual({
      name: 'co_managed',
      includeRestrictedDocuments: false,
      includeUnclassifiedFolderRules: false,
      excludeCommercialTime: true,
      includeBilling: false,
      redactPrivateConversationFiles: true,
      includeFiles: true,
    });
  });

  it('gives a tenant its own private, draft and unclassified content', () => {
    const profile = tenantOwnerExportProfile({ includeFiles: true });
    expect(profile.name).toBe('tenant_owner');
    expect(profile.includeRestrictedDocuments).toBe(true);
    expect(profile.includeUnclassifiedFolderRules).toBe(true);
    expect(profile.redactPrivateConversationFiles).toBe(false);
  });

  it('carries commercial time and the billing domain', () => {
    const profile = tenantOwnerExportProfile({ includeFiles: true });
    expect(profile.excludeCommercialTime).toBe(false);
    expect(profile.includeBilling).toBe(true);
  });

  it('keeps every billing entity out of a co-managed export', () => {
    expect(CO_MANAGED_EXPORT_PROFILE.includeBilling).toBe(false);
    expect(AMP_BILLING_TABLES).toContain('invoices');
    expect(AMP_BILLING_TABLES).toContain('quotes');
    expect(AMP_BILLING_TABLES).toContain('contracts');
  });

  it('records a records-only run on the profile', () => {
    expect(tenantOwnerExportProfile({ includeFiles: false }).includeFiles).toBe(false);
  });
});

describe('workspace export failures', () => {
  it('names the limit, its value and the entity', () => {
    const error = new WorkspaceExportLimitError('rowsPerEntity', 'tickets', AMP_LIMITS.rowsPerEntity);
    expect(error.name).toBe('WorkspaceExportLimitError');
    expect(error.limit).toBe('rowsPerEntity');
    expect(error.entity).toBe('tickets');
    expect(error.message).toBe('The AMP rowsPerEntity limit of 500000 was exceeded while exporting tickets.');
  });

  it('distinguishes a cancellation from a failure', () => {
    expect(new WorkspaceExportCancelledError().name).toBe('WorkspaceExportCancelledError');
  });
});
