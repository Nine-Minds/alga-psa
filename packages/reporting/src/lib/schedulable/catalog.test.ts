import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  findSchedulableReport,
  isSchedulableReport,
  permitsContactRecipients,
  SCHEDULABLE_REPORTS,
} from './catalog';
import { RELATIVE_RANGE_TOKENS } from '../../actions/relativeRange';

/**
 * The hub's own catalog, read as source text. The schedulable rows have to agree
 * with it about products and tier: a report the hub locks behind Pro must not be
 * mailable on Essentials, and the two lists are only ever going to stay aligned
 * if something fails when they drift.
 */
const HUB_SOURCE = readFileSync(
  new URL('../../../../msp-composition/src/reports/Reports.tsx', import.meta.url),
  'utf8',
);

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
  return [...block.matchAll(/^\s{4}reportId: '([^']+)',$/gm)].map((match) => match[1]);
}

function hubRow(reportId: string): { products: string[]; minimumTier: string; titleKey: string } {
  const start = HUB_SOURCE.indexOf(`id: '${reportId}'`);
  expect(start, `${reportId} is not in the hub catalog`).toBeGreaterThanOrEqual(0);
  const block = HUB_SOURCE.slice(start, start + 900);
  const products = /products: \[([^\]]*)\]/.exec(block)?.[1] ?? '';
  const tier = /minimumTier: '([a-z]+)'/.exec(block)?.[1] ?? '';
  const titleKey = /titleKey: '([^']+)'/.exec(block)?.[1] ?? '';
  return {
    products: [...products.matchAll(/'([a-z]+)'/g)].map((match) => match[1]),
    minimumTier: tier,
    titleKey,
  };
}

describe('schedulable report catalog', () => {
  it('covers the eight reports the hub ships today', () => {
    expect(SCHEDULABLE_REPORTS.map((report) => report.reportId)).toEqual([
      'ticket-workload',
      'ticket-aging',
      'email-channel-health',
      'time-utilization',
      'team-performance',
      'employee-utilization',
      'project-hours',
      'deferred-revenue',
    ]);
  });

  it('mirrors the hub catalog product and tier gates exactly', () => {
    for (const report of SCHEDULABLE_REPORTS) {
      const hub = hubRow(report.reportId);
      expect([...report.products], report.reportId).toEqual(hub.products);
      expect(report.minimumTier, report.reportId).toBe(hub.minimumTier);
      expect(report.titleKey, report.reportId).toBe(hub.titleKey);
    }
  });

  it('has a runner for every declared report, and declares every runner', () => {
    // The gap this closes: a catalog row with no runner would be offered in the
    // dialog and then fail every send.
    expect(declaredRunnerIds().sort()).toEqual(SCHEDULABLE_REPORTS.map((r) => r.reportId).sort());
  });

  it('requires reports:read of every report, which is what each action checks', () => {
    for (const report of SCHEDULABLE_REPORTS) {
      expect([...report.requiredPermissions], report.reportId).toContain('reports:read');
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
    expect(SCHEDULABLE_REPORTS.filter((report) => report.perClient)).toEqual([]);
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
    expect(isSchedulableReport('contract-reports')).toBe(false);
    expect(findSchedulableReport('nope')).toBeUndefined();
  });
});
