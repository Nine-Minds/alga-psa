// @vitest-environment node

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { findReport } from '@alga-psa/reporting/catalog';

const view = readFileSync(resolve(__dirname, './ProjectHoursReport.tsx'), 'utf8');
const registry = readFileSync(resolve(__dirname, './reportModules.tsx'), 'utf8');
const hub = readFileSync(resolve(__dirname, './ReportsHub.tsx'), 'utf8');

describe('Project Hours report wiring', () => {
  it('is one catalog entry plus one module', () => {
    const entry = findReport('project-hours')!;
    expect(entry.titleKey).toBe('reportsPage.reportCatalog.projectHours.title');
    expect(entry.category).toBe('operations');
    expect(entry.minimumTier).toBe('pro');
    expect(entry.products).toEqual(['psa']);

    expect(registry).toContain("'project-hours': asModule(() => import('./ProjectHoursReport'))");
  });

  it('declares no range at all, rather than being handed one it would ignore', () => {
    // Budget-versus-actual is cumulative, so a 7/30/90d selector does not narrow it; showing
    // "Last 30 days" over these numbers would be a lie.
    const entry = findReport('project-hours')!;
    expect(entry.rangeMode).toBe('none');
    // The entry carries the sentence the header shows where the range control would be, so the hub
    // explains the window rather than knowing this report by name.
    expect(entry.fixedWindowKey).toBe('reportsPage.dateRange.allActiveProjects');
    expect(hub).toContain('t(selected.fixedWindowKey');
    expect(hub).toContain("selected.rangeMode === 'days' ? range : undefined");
  });

  it('handles the loading and error states of the report action', () => {
    expect(view).toContain('getProjectHoursReport()');
    expect(view).toContain('if (isReportActionError(data))');
    expect(view).toContain('if (error) return');
    expect(view).toContain('if (!report) return <LoadingReport />;');
    expect(view).toContain('cancelled = true;');
  });

  it('renders estimate-aware metrics, including projects with no estimate', () => {
    expect(view).toContain("t('reportsPage.metrics.budgetedHours'");
    expect(view).toContain("t('reportsPage.metrics.estimatedHours'");
    expect(view).toContain("t('reportsPage.metrics.actualHours'");
    expect(view).toContain("t('reportsPage.metrics.projectsOverEstimate'");
    expect(view).toContain("t('reportsPage.empty.noEstimate'");
    expect(view).toContain('percentUsed === null');
  });

  it('provides a print variant and a CSV of the same payload', () => {
    expect(view).toContain('<PrintReportRoot>');
    expect(view).toContain('<PrintHeader title={printTitle} subtitle={printSubtitle} />');
    expect(view).toContain('<PrintSummary metrics={summaryMetrics} />');
    expect(view).toContain('<PrintableTable');
    expect(view).toContain('useRegisterReportCsv(useMemo(() => (report ? () => buildCsv(report, t) : null)');
    expect(view).toContain('export function buildCsv(');
  });

  it('shares the report chrome with the other modules instead of copying it', () => {
    expect(view).toContain("} from './reportPrimitives';");
  });
});
