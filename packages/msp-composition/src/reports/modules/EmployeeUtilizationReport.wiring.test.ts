// @vitest-environment node

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { findReport } from '@alga-psa/reporting/catalog';

const view = readFileSync(resolve(__dirname, './EmployeeUtilizationReport.tsx'), 'utf8');
const registry = readFileSync(resolve(__dirname, '../reportModules.tsx'), 'utf8');
const hub = readFileSync(resolve(__dirname, '../ReportsHub.tsx'), 'utf8');

describe('Employee Utilization report wiring', () => {
  it('is one catalog entry plus one module, with nothing else to register', () => {
    const entry = findReport('employee-utilization')!;
    expect(entry.titleKey).toBe('reportsPage.reportCatalog.employeeUtilization.title');
    expect(entry.category).toBe('operations');
    expect(entry.minimumTier).toBe('pro');
    expect(entry.products).toEqual(['psa']);
    expect(entry.rangeMode).toBe('days');
    // Per-person hours, so the roster needs the timesheet permission.
    expect(entry.employeeScope).toBe('roster-or-self');

    expect(registry).toContain(
      "'employee-utilization': asModule(() => import('./modules/EmployeeUtilizationReport'))",
    );
    // The hub mounts whatever the registry returns; it knows no report by name.
    expect(hub).toContain('const Module = selected ? reportModuleFor(selected.id) : undefined;');
  });

  it('handles the loading and error states of the report action', () => {
    expect(view).toContain('getEmployeeUtilizationReport(range)');
    expect(view).toContain('if (isReportActionError(data))');
    expect(view).toContain('if (error) return');
    expect(view).toContain('if (!report) return <LoadingReport />;');
    // The effect re-runs per range — preset or custom — and drops results from a stale one.
    expect(view).toContain('}, [range, t, onWindowLoaded]);');
    expect(view).toContain('cancelled = true;');
  });

  it('renders capacity-aware metrics, including employees without capacity', () => {
    expect(view).toContain("t('reportsPage.metrics.workedHours'");
    expect(view).toContain("t('reportsPage.metrics.capacityHours'");
    expect(view).toContain("t('reportsPage.metrics.utilization'");
    expect(view).toContain("t('reportsPage.metrics.usersWithoutCapacity'");
    expect(view).toContain('report.summary.usersWithoutCapacity');
    expect(view).toContain("t('reportsPage.empty.noCapacity'");
    expect(view).toContain('row.utilizationPercent === null ?');
    expect(view).toContain('report.summary.overallUtilizationPercent === null');
  });

  it('says when the figures cover less than the roster', () => {
    // Both narrowed cases are marked, not just the self-only one: a manager's team utilization is
    // not the tenant's either, and the summary above the table is summed over that subset.
    expect(view).toContain('<RosterScopeNote scope={report.rosterScope} t={t} />');
  });

  it('provides a print variant and a CSV of the same payload', () => {
    expect(view).toContain('<PrintReportRoot>');
    expect(view).toContain('<PrintHeader title={printTitle} subtitle={printSubtitle} />');
    expect(view).toContain('<PrintSummary');
    expect(view).toContain('<PrintableTable');
    // The CSV builder is registered only once a payload exists, so the hub's button stays disabled
    // until the server has actually answered.
    expect(view).toContain('useRegisterReportCsv(useMemo(() => (report ? () => buildCsv(');
    expect(view).toContain('export function buildCsv(');
  });

  it('shares the report chrome and the window subtitle instead of copying them', () => {
    expect(view).toContain("} from '../reportPrimitives';");
    expect(view).toContain("from './reportShared'");
  });
});

describe('the hub owns the window, not the module', () => {
  it('switches to a custom window only once both bounds are picked, and back on a preset', () => {
    expect(hub).toContain('<DateRangePicker');
    expect(hub).toContain('customRange.from && customRange.to');
    expect(hub).toContain('formatLocalYMD(customRange.from)');
    // A complete span the report cannot cover is checked, not sent.
    expect(hub).toContain('checkReportDateRange(picked');
    expect(hub).toContain('customPick && !customPick.problem ? customPick.range : rangeDays');
    // Clicking a preset clears the custom span rather than leaving two filters on.
    expect(hub).toContain('setCustomRange({ from: undefined, to: undefined });');
    // The subtitle labels a custom span by its bounds and follows the window the server echoed.
    expect(hub).toContain('rangeSubtitle(');
    expect(hub).toContain('loadedWindow ??');
  });

  it('shows the range controls only for a report whose entry asks for them', () => {
    expect(hub).toContain("{rangeMode === 'days' ? (");
    expect(hub).toContain("{rangeMode === 'monthly' ? (");
  });
});
