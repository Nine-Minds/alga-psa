import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const source = readFileSync(new URL('./getDeferredRevenueReport.ts', import.meta.url), 'utf8');

function deferredRevenueSection(): string {
  const start = source.indexOf('export const getDeferredRevenueReport');
  expect(start).toBeGreaterThanOrEqual(0);
  return source.slice(start);
}

describe('deferred revenue report action contract', () => {
  it('gates on the catalog entry, independently of the page', () => {
    const section = deferredRevenueSection();

    // One assertion carries internal-only, reports.read + billing.read, the tier floor and the
    // unrestricted-only refusal, because all of those live on the catalog entry rather than here.
    expect(section).toContain("assertReportAccess(user, tenant, 'deferred-revenue', knex)");
    expect(source).toContain("from '../../catalog/assertReportAccess'");
  });

  it('is a withAuth server action and returns reporting error shapes', () => {
    const section = deferredRevenueSection();

    expect(section).toContain('withAuth(');
    expect(source).toContain("'use server';");
    expect(source).toContain('ReportingActionError');
    expect(source).toContain('reportingActionErrorFrom(error)');
  });

  it('validates the month parameter before touching the database', () => {
    const section = deferredRevenueSection();

    expect(section).toContain('InputSchema.safeParse(input)');
    expect(source).toContain('isValidMonth');
  });

  it('derives everything live from the ledgers — no snapshot tables', () => {
    const section = deferredRevenueSection();

    expect(section).toContain('buildDeferredRevenueReport(knex, tenant,');
    expect(section).not.toContain('snapshot');
    expect(section).not.toContain('deferred_revenue_report');
  });
});
