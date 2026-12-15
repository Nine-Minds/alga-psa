import { describe, expect, it } from 'vitest';
import { AMP_BILLING_TABLES } from '@alga-psa/migration-spec';
import { WORKSPACE_EXPORT_ROWS_PER_ENTITY } from '@alga-psa/jobs/lib/migrations/types';
import type { AmpPackageRows } from '@alga-psa/migration-spec';
import {
  CO_MANAGED_EXPORT_PROFILE,
  WorkspaceExportCancelledError,
  WorkspaceExportLimitError,
  declareOwnStoreContent,
  declareFinancialCoverage,
  tenantOwnerExportProfile,
} from '@/lib/migrations/workspaceExport';
import { EXPORT_EXCLUSION_COPY } from '@/components/settings/migrations/migrationUi';
import englishSettings from '../../../../public/locales/en/msp/settings.json';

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

  it('discloses financial coverage gaps only for tenant-owner exports', () => {
    const notes: unknown[] = [];
    const exclude = (...args: unknown[]) => { notes.push(args); };
    declareFinancialCoverage(CO_MANAGED_EXPORT_PROFILE, exclude);
    expect(notes).toEqual([]);
    declareFinancialCoverage(tenantOwnerExportProfile({ includeFiles: true }), exclude);
    expect(notes).toEqual([['deferred', expect.stringContaining('cannot restore tenant balances'), { code: 'FINANCIAL_HISTORY_UNSUPPORTED' }]]);
  });

  it('records a records-only run on the profile', () => {
    expect(tenantOwnerExportProfile({ includeFiles: false }).includeFiles).toBe(false);
  });
});

describe('workspace export failures', () => {
  it('names the limit, its value and the entity', () => {
    const error = new WorkspaceExportLimitError('rowsPerEntity', 'tickets', WORKSPACE_EXPORT_ROWS_PER_ENTITY);
    expect(error.name).toBe('WorkspaceExportLimitError');
    expect(error.limit).toBe('rowsPerEntity');
    expect(error.entity).toBe('tickets');
    expect(error.message).toBe('The AMP rowsPerEntity limit of 500000 was exceeded while exporting tickets.');
  });

  it('distinguishes a cancellation from a failure', () => {
    expect(new WorkspaceExportCancelledError().name).toBe('WorkspaceExportCancelledError');
  });
});

/**
 * A package has to be truthful about what it withheld. A tenant exporting its
 * own data owns the conversation store it read, so the co-managed statement
 * about MSP-private stores would be a claim the package does not honour.
 */
describe('what each profile says it withheld', () => {
  const snapshotExclusions = () => [
    { package_record_id: 'credential-vault-excluded', reason: 'secret', detail: 'Credential vault material…' },
    { package_record_id: 'msp-private-stores-excluded', reason: 'msp_private', detail: 'MSP-owned private conversation stores…' },
  ];

  it('replaces the MSP-private statement for a tenant exporting its own store', () => {
    const rows = { exclusions: snapshotExclusions() } as never as AmpPackageRows;
    declareOwnStoreContent(rows, tenantOwnerExportProfile({ includeFiles: true }));

    expect(rows.exclusions!.map(exclusion => exclusion.package_record_id)).toEqual([
      'credential-vault-excluded',
      'cross-tenant-stores-excluded',
    ]);
    expect(rows.exclusions![1].detail).toMatch(/another tenant/);
  });

  it('leaves a co-managed export’s statement exactly as it was', () => {
    const rows = { exclusions: snapshotExclusions() } as never as AmpPackageRows;
    declareOwnStoreContent(rows, CO_MANAGED_EXPORT_PROFILE);
    expect(rows.exclusions).toEqual(snapshotExclusions());
  });

  it('has a translatable code and copy for the statement it adds', () => {
    expect(EXPORT_EXCLUSION_COPY).toHaveProperty('CROSS_TENANT_STORES');
    expect(englishSettings.importExport.export.exclusionDetails).toHaveProperty('CROSS_TENANT_STORES');
  });
});
