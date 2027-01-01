import { describe, expect, it } from 'vitest';
import { AMP_LIMITS } from '@alga-psa/migration-spec';
import {
  TENANT_EXPORT_TRANSITIONS,
  WORKSPACE_EXPORT_ROWS_PER_ENTITY,
  canTransitionTenantExport,
  summarizeTenantExportLimits,
  tenantExportStatesInto,
  type TenantExportState,
} from '@/lib/migrations/types';

const STATES = Object.keys(TENANT_EXPORT_TRANSITIONS) as TenantExportState[];

describe('tenant export state machine', () => {
  it('admits only the lifecycle moves an export can make', () => {
    expect(canTransitionTenantExport('queued', 'running')).toBe(true);
    expect(canTransitionTenantExport('running', 'completed')).toBe(true);
    expect(canTransitionTenantExport('running', 'cancelled')).toBe(true);
    expect(canTransitionTenantExport('completed', 'expired')).toBe(true);
  });

  it('refuses illegal moves', () => {
    expect(canTransitionTenantExport('completed', 'running')).toBe(false);
    expect(canTransitionTenantExport('expired', 'completed')).toBe(false);
    expect(canTransitionTenantExport('failed', 'running')).toBe(false);
    expect(canTransitionTenantExport('cancelled', 'completed')).toBe(false);
  });

  it('leaves every terminal state terminal', () => {
    for (const state of ['failed', 'cancelled', 'expired'] as TenantExportState[]) {
      expect(TENANT_EXPORT_TRANSITIONS[state]).toEqual([]);
    }
  });

  // The repository derives its WHERE state IN (...) from this, so an illegal
  // move updates no row instead of rewriting a finished export.
  it('derives the source states of each move from the same map', () => {
    expect(tenantExportStatesInto('running')).toEqual(['queued']);
    expect(tenantExportStatesInto('completed')).toEqual(['running']);
    expect(tenantExportStatesInto('failed')).toEqual(['queued', 'running']);
    expect(tenantExportStatesInto('cancelled')).toEqual(['queued', 'running']);
    expect(tenantExportStatesInto('expired')).toEqual(['completed']);
    for (const state of STATES) {
      for (const target of tenantExportStatesInto(state)) {
        expect(canTransitionTenantExport(target, state)).toBe(true);
      }
    }
  });
});

describe('what the estimate calls a problem', () => {
  const estimate = (overrides: Partial<Parameters<typeof summarizeTenantExportLimits>[0]> = {}) =>
    summarizeTenantExportLimits({
      totalRows: 1_000,
      fileCount: 10,
      fileBytes: 1_000_000,
      oversizeFileCount: 0,
      packageBytes: AMP_LIMITS.packageBytes,
      largestEntity: { entity: 'tickets', count: 400 },
      ...overrides,
    });

  it('says a tenant inside every limit fits with its files', () => {
    expect(estimate()).toEqual({ exceeded: [], notices: [], fitsWithFiles: true, fitsRecordsOnly: true });
  });

  // One file over the per-file limit is excluded by the exporter and declared;
  // it must not turn "all of my data" into a records-only export.
  it('treats a single oversize attachment as a notice, not an overage', () => {
    const result = estimate({ oversizeFileCount: 3 });
    expect(result.exceeded).toEqual([]);
    expect(result.notices).toEqual([
      { limit: 'attachmentBytes', value: AMP_LIMITS.attachmentBytes, actual: 3 },
    ]);
    expect(result.fitsWithFiles).toBe(true);
  });

  it('blocks on the file total and offers records only', () => {
    const result = estimate({ fileBytes: AMP_LIMITS.packageBytes + 1 });
    expect(result.exceeded).toEqual([
      { limit: 'packageBytes', value: AMP_LIMITS.packageBytes, actual: AMP_LIMITS.packageBytes + 1 },
    ]);
    expect(result).toMatchObject({ fitsWithFiles: false, fitsRecordsOnly: true });
  });

  it('measures the file total against a storage ceiling lower than the AMP limit', () => {
    const result = estimate({ fileBytes: 600_000_000, packageBytes: 524_288_000 });
    expect(result.exceeded).toEqual([{ limit: 'packageBytes', value: 524_288_000, actual: 600_000_000 }]);
  });

  // Dropping the files cannot shrink a row count, so records-only is no escape.
  it('offers no records-only way out of a row-count overage', () => {
    // The export's own per-entity budget, which is lower than the limit a
    // package may be read at: the dialog refuses what the writer would refuse.
    const entity = estimate({ largestEntity: { entity: 'tickets', count: WORKSPACE_EXPORT_ROWS_PER_ENTITY + 1 } });
    expect(entity.exceeded).toEqual([
      {
        limit: 'rowsPerEntity',
        value: WORKSPACE_EXPORT_ROWS_PER_ENTITY,
        actual: WORKSPACE_EXPORT_ROWS_PER_ENTITY + 1,
        entity: 'tickets',
      },
    ]);
    expect(entity).toMatchObject({ fitsWithFiles: false, fitsRecordsOnly: false });

    const total = estimate({ totalRows: AMP_LIMITS.rowsPerPackage + 1 });
    expect(total).toMatchObject({ fitsWithFiles: false, fitsRecordsOnly: false });
  });

  // Written page by page, so only the limit of the format applies to them.
  it('lets a streamed record type grow past what an export holds in memory', () => {
    const streamed = (count: number) => estimate({ totalRows: count, largestStreamedEntity: { entity: 'audit_entries', count } });
    expect(streamed(AMP_LIMITS.rowsPerEntity).fitsRecordsOnly).toBe(true);
    expect(streamed(AMP_LIMITS.rowsPerEntity + 1).exceeded)
      .toEqual([{ limit: 'rowsPerEntity', value: AMP_LIMITS.rowsPerEntity, actual: AMP_LIMITS.rowsPerEntity + 1, entity: 'audit_entries' }]);
  });

  it('counts the files of a package against the ZIP entry limit', () => {
    const result = estimate({ fileCount: AMP_LIMITS.zipEntries + 1 });
    expect(result.exceeded).toEqual([
      { limit: 'zipEntries', value: AMP_LIMITS.zipEntries, actual: AMP_LIMITS.zipEntries + 1 },
    ]);
    expect(result.fitsRecordsOnly).toBe(true);
  });

  // The CSV bundle writes one entry per entity plus its manifest, README,
  // exclusion list and file index, so a tenant right at the file ceiling does
  // not in fact fit — the dialog has to say so before the runner finds out.
  it('counts the bundle\'s own entries, not the files alone', () => {
    const result = estimate({ fileCount: AMP_LIMITS.zipEntries - 2, entityCount: 20 });
    expect(result.exceeded).toEqual([
      { limit: 'zipEntries', value: AMP_LIMITS.zipEntries, actual: AMP_LIMITS.zipEntries + 22 },
    ]);
  });
});
