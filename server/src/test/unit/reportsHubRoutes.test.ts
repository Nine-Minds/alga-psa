import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const repoRoot = path.resolve(process.cwd(), '..');
const read = (relativePath: string) => fs.readFileSync(path.join(repoRoot, relativePath), 'utf8');

const REPORT_ROUTE = 'server/src/app/msp/reports/[reportId]/page.tsx';
const HUB_ROUTE = 'server/src/app/msp/reports/page.tsx';
const ACCESS_HELPER = 'server/src/lib/reportsHubAccess.ts';

describe('/msp/reports/[reportId]', () => {
  const source = read(REPORT_ROUTE);

  it('answers an inaccessible report exactly as it answers an unknown one', () => {
    // One membership test against the accessible set, one notFound(): there is no branch that could
    // tell a caller "that report exists but is not for you".
    expect(source).toContain('const reports = await loadAccessibleReports();');
    expect(source).toContain("if (!reports.some((report) => report.id === reportId)) {");
    expect(source).toContain('notFound();');
    // Exactly one refusal path, so a 404 is the only answer.
    expect(source.match(/notFound\(\)/g) ?? []).toHaveLength(1);
    expect(source).not.toContain('redirect(');
    expect(source).not.toContain('403');
  });

  it('does not name an inaccessible report in its page title either', () => {
    expect(source).toContain('// An inaccessible report must not even name itself in the tab title.');
    expect(source).toContain("return { title: t('msp.reports.title', { defaultValue: 'Reports' }) };");
  });

  it('restores the window from the query string, falling back when a link is half-written', () => {
    expect(source).toContain("parseDays(firstValue(query.days))");
    expect(source).toContain("parseRange(firstValue(query.from), firstValue(query.to), firstValue(query.timeZone))");
    expect(source).toContain("parseMonth(firstValue(query.month))");
    // A ?days= value that is not a preset, or only one of from/to, must not be trusted.
    expect(source).toContain('(PRESET_DAYS as readonly number[]).includes(parsed)');
    expect(source).toContain('isDay(from) && isDay(to) ? { from, to, ...(timeZone ? { timeZone } : {}) } : null');
    // ...and neither must a ?month= that is not a month: it would reach the action and come back as a
    // validation error, which reads as a broken report rather than a broken link.
    expect(source).toContain('raw && isValidMonth(raw) ? raw : null');
  });

  it('hands the hub only the reports the server already agreed to', () => {
    expect(source).toContain('reports={reports}');
    expect(source).not.toContain('REPORT_CATALOG');
  });
});

describe('/msp/reports', () => {
  const source = read(HUB_ROUTE);

  it('redirects into the accessible set rather than a fixed first report', () => {
    expect(source).toContain('const reports = await loadAccessibleReports();');
    expect(source).toContain('const first = reports[0];');
    expect(source).toContain('redirect(`/msp/reports/${first.id}`);');
  });

  it('shows an empty state instead of redirecting a viewer who may open nothing', () => {
    expect(source).toContain('if (!first) {');
    expect(source).toContain('<ReportsHubEmpty />');
  });
});

describe('the one access helper both routes use', () => {
  const source = read(ACCESS_HELPER);

  it('resolves the subject from the request and filters the catalog with the shared function', () => {
    expect(source).toContain('resolveReportAccessSubject(user, user.tenant, knex, product)');
    expect(source).toContain('accessibleReports(REPORT_CATALOG, subject)');
  });

  it('treats a missing session as access to nothing', () => {
    expect(source).toContain('if (!user?.tenant) return null;');
  });

  it('exempts nothing for a report opened outside the hub', () => {
    // A page outside the hub mounts the same component, whose data action asserts the whole catalog
    // entry: exempting a rule here would load the page and then be refused the figures. Where a rule
    // should not apply to these reports it is dropped in the catalog (INVENTORY_HAS_NO_PLAN_FLOOR),
    // not skipped at one of the three places that enforce it.
    expect(source).toContain('return reportRefusalFor(entry, subject) === null;');
    expect(source).not.toMatch(/refusal === '/);
  });
});

describe('inventory report pages agree with the catalog', () => {
  const pages = [
    ['server/src/app/msp/inventory/margin/page.tsx', 'inventory-margin'],
    ['server/src/app/msp/inventory/write-offs/page.tsx', 'inventory-write-offs'],
    ['server/src/app/msp/inventory/ghost-usage/page.tsx', 'inventory-ghost-usage'],
    ['server/src/app/msp/inventory/value/page.tsx', 'inventory-value'],
  ] as const;

  it.each(pages)('%s 404s a viewer the hub hides it from', (relativePath, reportId) => {
    const source = read(relativePath);
    expect(source).toContain(`canOpenReportOutsideHub('${reportId}')`);
    expect(source).toContain('notFound();');
  });

  it.each(pages)('%s gates through the shared helper and nothing of its own', (relativePath) => {
    // One gate for the page and the report's data action, so a page can never load and then be refused
    // its figures. The plan floor these pages never had is dropped in the catalog, not here.
    const source = read(relativePath);
    expect(source).not.toContain('loadAccessibleReports');
    expect(source).not.toContain('resolveTenantTier');
    expect(source).not.toContain('hasPermission');
  });
});

describe('the deleted standalone deferred-revenue route', () => {
  it('is gone: the dynamic route serves the same URL under the catalog gate', () => {
    expect(fs.existsSync(path.join(repoRoot, 'server/src/app/msp/reports/deferred-revenue/page.tsx'))).toBe(
      false,
    );
  });
});

describe('the dashboard Reporting & Analytics card', () => {
  it('links to the hub instead of a coming-soon toast', () => {
    const source = read('server/src/components/dashboard/DashboardContainer.tsx');
    const card = source.slice(source.indexOf("id: 'reports',"));
    expect(card.slice(0, 400)).toContain("href: '/msp/reports'");
  });
});
