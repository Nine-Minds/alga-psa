// @vitest-environment node

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const catalog = readFileSync(resolve(__dirname, './Reports.tsx'), 'utf8');
const view = readFileSync(resolve(__dirname, './WarrantyAgingReport.tsx'), 'utf8');
const action = readFileSync(
  resolve(__dirname, '../../../reporting/src/actions/assetReportActions.ts'),
  'utf8',
);
/** The action's own body, so an import or a comment cannot satisfy an assertion about it. */
const actionBody = action.slice(action.indexOf('export const getWarrantyAgingReport'));
const actionCode = action.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');

describe('Warranty Aging report wiring', () => {
  it('is listed in the catalog under Assets and rendered from the selected-report switch', () => {
    expect(catalog).toContain("id: 'warranty-aging'");
    expect(catalog).toContain("titleKey: 'reportsPage.reportCatalog.warrantyAging.title'");
    expect(catalog).toContain("category: 'assets'");
    expect(catalog).toContain("selectedReportId === 'warranty-aging' ? (");
    expect(catalog).toContain('<WarrantyAgingView />');
    expect(catalog).toContain("assets: { key: 'reportsPage.categories.assets'");
  });

  it('declares the tier from the same constant the action enforces', () => {
    // A hub card that advertises one tier while the action enforces another is
    // either a locked report that answers or an open one that refuses.
    expect(catalog).toContain('minimumTier: WARRANTY_AGING_MINIMUM_TIER');
    expect(catalog).toContain("WARRANTY_AGING_MINIMUM_TIER,\n} from '@alga-psa/types'");
    expect(action).toContain('tierAtLeast(tier, WARRANTY_AGING_MINIMUM_TIER)');
    expect(action).toContain("from '@alga-psa/types'");
  });

  it('is measured from today, so the range selector does not narrow it', () => {
    expect(catalog).toContain("selectedReportId !== 'project-hours' && selectedReportId !== 'warranty-aging'");
    expect(catalog).toContain("t('reportsPage.dateRange.warrantyAsOfToday'");
  });

  it('gates the action on internal user, reports:read, asset:read, the tier and the client scope', () => {
    expect(action).toContain("user.user_type !== 'internal'");
    expect(action).toContain('await assertCanReadReports(user, knex as Knex)');
    // Both halves: a hub report built out of asset rows answers to both
    // permissions, so losing assets loses the report with them.
    expect(actionCode).toContain("hasPermission(user, 'reports', 'read', knex)");
    expect(actionCode).toContain("hasPermission(user, 'asset', 'read', knex)");
    expect(action).toContain('const deniedByTier = await tierRefusal(tenant)');
    expect(action).toContain("reportId: 'assets.warrantyAging'");
    expect(action).toContain('clientOutOfScopeError(knex, tenant, user, input.clientId)');
    // The order matters: nothing is read before every gate has passed.
    expect(actionBody.indexOf('clientScopedTenantDb')).toBeGreaterThan(actionBody.indexOf('assertCanReadReports'));
    expect(actionBody.indexOf('clientScopedTenantDb')).toBeGreaterThan(actionBody.indexOf('clientOutOfScopeError'));
    expect(actionBody.indexOf('assertCanReadReports')).toBeGreaterThan(actionBody.indexOf("user.user_type !== 'internal'"));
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

  it('offers print and CSV of what it shows', () => {
    expect(view).toContain('<PrintReportRoot>');
    expect(view).toContain('<PrintHeader title={printTitle} subtitle={printSubtitle} />');
    expect(view).toContain('<PrintSummary metrics={summaryMetrics} />');
    expect(view).toContain('<PrintableTable');
    expect(view).toContain('downloadCsv(`warranty-aging-${report.asOf}.csv`');
  });

  it('shares the report chrome with the other embedded views instead of copying it', () => {
    expect(view).toContain("} from './reportPrimitives';");
  });
});
