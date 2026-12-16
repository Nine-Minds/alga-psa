import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReportAccessSubject } from '@alga-psa/reporting/catalog';

/**
 * The route's refusal, executed rather than grepped.
 *
 * `reportsHubRoutes.test.ts` pins the shape of the guard in the source; this runs it: a portal session, a
 * tenant below the tier floor and a role without the report's permission each get the same `notFound()` as
 * an id that does not exist, and the hub is never rendered with a report the server did not agree to.
 */

const NOT_FOUND = new Error('NEXT_NOT_FOUND');

const getCurrentUserMock = vi.fn();
const getCurrentTenantProductMock = vi.fn();
const resolveSubjectMock = vi.fn();
const notFoundMock = vi.fn(() => {
  throw NOT_FOUND;
});
/** The page only *creates* the hub element, so the assertions read its props rather than a call. */
const hubMock = vi.fn(() => null);

vi.mock('next/navigation', () => ({ notFound: notFoundMock, redirect: vi.fn() }));
vi.mock('@alga-psa/auth', () => ({ getCurrentUser: getCurrentUserMock }));
vi.mock('@alga-psa/db', () => ({ createTenantKnex: vi.fn(async () => ({ knex: {} })) }));
vi.mock('@/lib/productAccess', () => ({ getCurrentTenantProduct: getCurrentTenantProductMock }));
vi.mock('@alga-psa/reporting/catalog/resolveReportSubject', () => ({
  resolveReportAccessSubject: resolveSubjectMock,
}));
vi.mock('@alga-psa/msp-composition/reports/ReportsHub', () => ({ default: hubMock }));
vi.mock('@alga-psa/ui/lib/i18n/serverOnly', () => ({
  getServerTranslation: async () => ({
    t: (key: string, options?: { defaultValue?: string }) => options?.defaultValue ?? key,
  }),
}));

const ReportPage = (await import('../../app/msp/reports/[reportId]/page')).default;
const { generateMetadata } = await import('../../app/msp/reports/[reportId]/page');

function subject(overrides: Partial<ReportAccessSubject> = {}): ReportAccessSubject {
  return {
    userType: 'internal',
    product: 'psa',
    tier: 'pro',
    grantedPermissions: new Set([
      'reports:read',
      'ticket:read',
      'billing:read',
      'inventory:read',
      'opportunities:read',
      'billing_profile_report:read',
    ]),
    clientScopeNarrowed: false,
    ...overrides,
  };
}

const render = (reportId: string) =>
  ReportPage({ params: Promise.resolve({ reportId }), searchParams: Promise.resolve({}) });

beforeEach(() => {
  vi.clearAllMocks();
  notFoundMock.mockImplementation(() => {
    throw NOT_FOUND;
  });
  getCurrentUserMock.mockResolvedValue({ user_id: 'user-1', tenant: 'tenant-1', user_type: 'internal' });
  getCurrentTenantProductMock.mockResolvedValue('psa');
  resolveSubjectMock.mockResolvedValue(subject());
});

describe('/msp/reports/[reportId] refusals', () => {
  it('mounts a report the viewer may open', async () => {
    const element = await render('ticket-workload');

    expect(notFoundMock).not.toHaveBeenCalled();
    expect(element.type).toBe(hubMock);
    expect(element.props).toMatchObject({ selectedReportId: 'ticket-workload' });
    // Only the agreed set reaches the browser.
    expect(element.props.reports.map((report: { id: string }) => report.id)).toContain('ticket-workload');
  });

  it('404s an id that does not exist', async () => {
    await expect(render('not-a-report')).rejects.toBe(NOT_FOUND);
  });

  it('404s every report for a client-portal session, whatever permissions it holds', async () => {
    resolveSubjectMock.mockResolvedValue(subject({ userType: 'client', clientScopeNarrowed: true }));

    for (const reportId of ['ticket-workload', 'sla', 'profitability', 'inventory-margin']) {
      await expect(render(reportId)).rejects.toBe(NOT_FOUND);
    }
  });

  it('404s a pro report below the tier floor but keeps the solo ones', async () => {
    resolveSubjectMock.mockResolvedValue(subject({ tier: 'solo' }));

    await expect(render('team-performance')).rejects.toBe(NOT_FOUND);
    expect((await render('ticket-workload')).props.selectedReportId).toBe('ticket-workload');
  });

  it('404s the inventory reports for a role without inventory access', async () => {
    resolveSubjectMock.mockResolvedValue(subject({ grantedPermissions: new Set(['reports:read']) }));

    for (const reportId of ['inventory-margin', 'inventory-write-offs', 'inventory-ghost-usage']) {
      await expect(render(reportId)).rejects.toBe(NOT_FOUND);
    }
  });

  it('404s the billing reports for a role without billing access', async () => {
    resolveSubjectMock.mockResolvedValue(subject({ grantedPermissions: new Set(['reports:read']) }));

    for (const reportId of ['contract-reports', 'profitability', 'deferred-revenue']) {
      await expect(render(reportId)).rejects.toBe(NOT_FOUND);
    }
  });

  it('404s the unrestricted-only reports for a client-restricted viewer', async () => {
    resolveSubjectMock.mockResolvedValue(subject({ clientScopeNarrowed: true }));

    for (const reportId of ['deferred-revenue', 'inventory-margin', 'inventory-write-offs', 'profitability']) {
      await expect(render(reportId)).rejects.toBe(NOT_FOUND);
    }
    // The narrowed ones still open for them.
    expect((await render('inventory-ghost-usage')).props.selectedReportId).toBe('inventory-ghost-usage');
  });

  it('404s everything when there is no session', async () => {
    getCurrentUserMock.mockResolvedValue(null);

    await expect(render('ticket-workload')).rejects.toBe(NOT_FOUND);
    expect(resolveSubjectMock).not.toHaveBeenCalled();
  });

  it('does not name an inaccessible report in the tab title', async () => {
    resolveSubjectMock.mockResolvedValue(subject({ grantedPermissions: new Set(['reports:read']) }));

    const metadata = await generateMetadata({
      params: Promise.resolve({ reportId: 'profitability' }),
      searchParams: Promise.resolve({}),
    });

    expect(metadata.title).toBe('Reports');
    expect(String(metadata.title)).not.toContain('Profitability');
  });
});

it('validates scheduled context before passing it into the live hub', async () => {
  const context = { clientId: '11111111-1111-4111-8111-111111111111', filters: { compare: true } };
  const page = (raw: string) => ReportPage({ params: Promise.resolve({ reportId: 'spend-by-billing-profile' }), searchParams: Promise.resolve({ context: raw }) });
  expect((await page(JSON.stringify(context))).props.initialContext).toEqual(context);
  expect((await page(JSON.stringify({ ...context, filters: { compare: 'invalid' } }))).props.initialContext).toBeUndefined();
});

it.each(['America/New_York', 'Invalid/Region'])('validates the scheduled link timezone %s', async timeZone => {
  const range = { from: '2026-03-01', to: '2026-03-31' };
  const element = await ReportPage({
    params: Promise.resolve({ reportId: 'inventory-write-offs' }),
    searchParams: Promise.resolve({ ...range, timeZone }),
  });
  expect(element.props.initialRange).toEqual(timeZone === 'Invalid/Region' ? range : { ...range, timeZone });
});
