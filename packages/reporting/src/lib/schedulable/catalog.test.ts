import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  findSchedulableReport,
  isSchedulableReport,
  permitsContactRecipients,
  SCHEDULABLE_REPORTS,
} from './catalog';
import { findReport, REPORT_CATALOG } from '../../catalog/reportCatalog';
import { RELATIVE_RANGE_TOKENS } from '../../actions/relativeRange';

/**
 * The runners, read as source text rather than imported: runtime.ts pulls in the
 * 'use server' report actions and with them the whole auth/session graph, which
 * this unit lane deliberately does not load.
 */
const RUNTIME_SOURCE = readFileSync(new URL('./runtime.ts', import.meta.url), 'utf8');

function declaredRunnerIds(): string[] {
  const start = RUNTIME_SOURCE.indexOf('const RUNNERS: SchedulableReportRunner[]');
  expect(start).toBeGreaterThanOrEqual(0);
  const block = RUNTIME_SOURCE.slice(start);
  const native = [...block.matchAll(/^\s{4}reportId: '([^']+)',$/gm)].map((match) => match[1]);
  const hosted = readFileSync(new URL('./hostedRunners.ts', import.meta.url), 'utf8');
  return [...native, ...[...hosted.matchAll(/case '([^']+)':/g)].map((match) => match[1])];
}

describe('schedulable report catalog', () => {
  it('covers every report in the current hub', () => {
    expect(SCHEDULABLE_REPORTS.map((report) => report.reportId)).toEqual(REPORT_CATALOG.map((report) => report.id));
  });

  it('mirrors the hub catalog product and tier gates exactly', () => {
    for (const report of SCHEDULABLE_REPORTS) {
      const hub = findReport(report.reportId)!;
      expect([...report.products], report.reportId).toEqual(hub.products);
      expect(report.minimumTier, report.reportId).toBe(hub.minimumTier);
      expect(report.titleKey, report.reportId).toBe(hub.titleKey);
      expect(report.requiredPermissions).toEqual(hub.requiredPermissions.map(({ resource, action }) => `${resource}:${action}`));
      expect(report.rangeTokens.length === 0).toBe(hub.rangeMode === 'none');
      expect(Boolean(report.monthly)).toBe(hub.rangeMode === 'monthly');
    }
  });

  it('has a runner for every declared report, and declares every runner', () => {
    // The gap this closes: a catalog row with no runner would be offered in the
    // dialog and then fail every send.
    expect(declaredRunnerIds().sort()).toEqual(SCHEDULABLE_REPORTS.map((r) => r.reportId).sort());
  });

  it('carries every authoritative permission, including billing read', () => {
    for (const report of SCHEDULABLE_REPORTS) {
      expect(report.requiredPermissions.length, report.reportId).toBeGreaterThan(0);
      for (const permission of report.requiredPermissions) {
        expect(permission, report.reportId).toMatch(/^[a-z_]+:[a-z_]+$/);
      }
    }
  });

  it('offers only known relative-range tokens, and none at all where no window applies', () => {
    for (const report of SCHEDULABLE_REPORTS) {
      for (const token of report.rangeTokens) {
        expect(RELATIVE_RANGE_TOKENS, report.reportId).toContain(token);
      }
    }
    // Project hours are life-to-date against the estimate; the hub says so too.
    expect(findSchedulableReport('project-hours')!.rangeTokens).toEqual([]);
    // A monthly rollforward only makes sense for whole or running months.
    expect(findSchedulableReport('deferred-revenue')!.rangeTokens).toEqual(['previousMonth', 'monthToDate']);
  });

  it('ships no client-shareable report yet, and flags deferred revenue as financial', () => {
    // Every current report is tenant-wide or internal-operational, so there is
    // no client it is "about" and no contact set it could be safe for. The
    // first opt-in will be the per-client service summary.
    expect(SCHEDULABLE_REPORTS.filter((report) => report.clientShareable)).toEqual([]);
    expect(SCHEDULABLE_REPORTS.filter((report) => report.perClient).map((report) => report.reportId)).toEqual(['spend-by-billing-profile']);
    expect(findSchedulableReport('deferred-revenue')!.financial).toBe(true);
  });

  it('never permits contact recipients for a financial or tenant-wide report', () => {
    for (const report of SCHEDULABLE_REPORTS) {
      expect(permitsContactRecipients(report), report.reportId).toBe(false);
    }
    // A financial report stays closed to contacts even if someone opts it in.
    expect(
      permitsContactRecipients({
        ...findSchedulableReport('deferred-revenue')!,
        clientShareable: true,
        perClient: true,
      }),
    ).toBe(false);
    // A per-client, non-financial opt-in is the one shape that opens.
    expect(
      permitsContactRecipients({
        ...findSchedulableReport('ticket-workload')!,
        clientShareable: true,
        perClient: true,
      }),
    ).toBe(true);
  });

  it('answers lookups by id', () => {
    expect(isSchedulableReport('ticket-workload')).toBe(true);
    expect(isSchedulableReport('contract-reports')).toBe(true);
    expect(findSchedulableReport('deferred-revenue')!.requiredPermissions).toContain('billing:read');
    expect(REPORT_CATALOG.filter((entry) => !isSchedulableReport(entry.id))).toHaveLength(0);
    expect(findSchedulableReport('nope')).toBeUndefined();
  });
});
