// @vitest-environment node

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { findReport } from '@alga-psa/reporting/catalog';
import { WARRANTY_AGING_MINIMUM_TIER } from '@alga-psa/types';

const view = readFileSync(resolve(__dirname, './WarrantyAgingReport.tsx'), 'utf8');
const registry = readFileSync(resolve(__dirname, '../reportModules.tsx'), 'utf8');
const hub = readFileSync(resolve(__dirname, '../ReportsHub.tsx'), 'utf8');
const action = readFileSync(
  resolve(__dirname, '../../../../reporting/src/actions/assetReportActions.ts'),
  'utf8',
);
/** The action's own body, so an import or a comment cannot satisfy an assertion about it. */
const actionBody = action.slice(action.indexOf('export const getWarrantyAgingReport'));
const actionCode = action.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');

describe('Warranty Aging report wiring', () => {
  it('is one catalog entry plus one module', () => {
    const entry = findReport('warranty-aging')!;
    expect(entry.titleKey).toBe('reportsPage.reportCatalog.warrantyAging.title');
    expect(entry.category).toBe('assets');
    expect(entry.products).toEqual(['psa']);
    expect(entry.icon).toBe('shield-check');

    expect(registry).toContain("'warranty-aging': asModule(() => import('./modules/WarrantyAgingReport'))");
  });

  it('declares the tier and the permissions the action enforces, from the one entry', () => {
    // A hub card that advertises one tier while the action enforces another is either a locked
    // report that answers or an open one that refuses. `assertReportAccess` reads this entry, so
    // the card, the /msp/reports/<id> route and the action cannot disagree.
    const entry = findReport('warranty-aging')!;
    expect(entry.minimumTier).toBe(WARRANTY_AGING_MINIMUM_TIER);
    // Both halves: a hub report built out of asset rows answers to both permissions, so a tenant
    // taking assets away from a role takes this report with them.
    expect(entry.requiredPermissions).toEqual([
      { resource: 'reports', action: 'read' },
      { resource: 'asset', action: 'read' },
    ]);
    expect(entry.clientScope).toBe('narrowed');
  });

  it('is measured from today, so the hub offers no range control over it', () => {
    const entry = findReport('warranty-aging')!;
    expect(entry.rangeMode).toBe('none');
    // The entry carries the sentence the header shows where the range control would be.
    expect(entry.fixedWindowKey).toBe('reportsPage.dateRange.warrantyAsOfToday');
    expect(hub).toContain('t(selected.fixedWindowKey');
  });

  it('gates the action on the catalog entry and then on the caller client scope', () => {
    expect(action).toContain("assertReportAccess(user, tenant, 'warranty-aging', knex)");
    expect(action).toContain("reportId: 'assets.warrantyAging'");
    expect(action).toContain('clientOutOfScopeError(knex, tenant, user, input.clientId)');
    // The order matters: nothing is read before every gate has passed.
    expect(actionBody.indexOf('clientScopedTenantDb')).toBeGreaterThan(actionBody.indexOf('assertReportAccess'));
    expect(actionBody.indexOf('clientScopedTenantDb')).toBeGreaterThan(actionBody.indexOf('clientOutOfScopeError'));
    // And the gate it replaced stays gone: `reports:read` alone was the old hub-wide check.
    expect(action).not.toContain('assertCanReadReports');
  });

  it('reports on asset warranties, not on inventory stock units', () => {
    expect(action).toContain("scopedDb.table('assets as a')");
    expect(action).toContain("whereNotNull('a.warranty_end_date')");
    // The inventory report over stock_units stays untouched; this one is only
    // named in the docblock that says so.
    expect(actionCode).not.toContain('stock_units');
  });

  it('groups through the shared bucket spec rather than its own SQL buckets', () => {
    expect(action).toContain('bucketFor(');
    expect(action).toContain('WARRANTY_AGING_BUCKETS.map');
    expect(actionCode).not.toMatch(/count\(\*\) filter/i);
  });

  it('handles the loading and error states of the report action', () => {
    expect(view).toContain('getWarrantyAgingReport()');
    expect(view).toContain('if (isReportActionError(data))');
    expect(view).toContain('if (error) return');
    expect(view).toContain('if (!report) return <LoadingReport />;');
    expect(view).toContain('cancelled = true;');
  });

  it('provides a print variant and a CSV of the same payload', () => {
    expect(view).toContain('<PrintReportRoot>');
    expect(view).toContain('<PrintHeader title={printTitle} subtitle={printSubtitle} />');
    expect(view).toContain('<PrintSummary metrics={summaryMetrics} />');
    expect(view).toContain('<PrintableTable');
    expect(view).toContain('useRegisterReportCsv(');
    expect(view).toContain('export function buildCsv(');
  });

  it('shares the report chrome with the other modules instead of copying it', () => {
    expect(view).toContain("} from '../reportPrimitives';");
  });
});
