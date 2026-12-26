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
vi.mock('@alga-psa/auth', () => ({ getCurrentUser: getCurrentUserMock, getSession: async () => ({ user: {} }) }));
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

vi.mock('@/lib/serverProductRouteGuard', () => ({ enforceServerProductRoute: async () => null }));
vi.mock('@alga-psa/inventory/components', () => ({ InventoryValueReport: () => null }));
const InventoryPage = (await import('../../app/msp/inventory/value/page')).default;
const { canShowInventoryValue } = await import('../../lib/actions/inventoryValueNavigation');
const ReportPage = (await import('../../app/msp/reports/[reportId]/page')).default;
const { generateMetadata } = await import('../../app/msp/reports/[reportId]/page');

function subject(overrides: Partial<ReportAccessSubject> = {}): ReportAccessSubject {
  return {
    userType: 'internal',
    product: 'psa',
    tier: 'pro',
    grantedPermissions: new Set([
      'reports:read',
      'client:read',
      'ticket:read',
      'billing:read',
      'inventory:read',
      'opportunities:read',
      'billing_profile_report:read',
    ]),
    narrowedResources: new Set(),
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
    resolveSubjectMock.mockResolvedValue(subject({ userType: 'client', narrowedResources: new Set(['client']) }));

    for (const reportId of ['ticket-workload', 'sla', 'profitability', 'inventory-margin', 'client-service-summary']) {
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
    resolveSubjectMock.mockResolvedValue(subject({ narrowedResources: new Set(['client']) }));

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

  /**
   * The three paired-permission reports, which have no page of their own under /msp/reports: this route
   * is the only way in, so every refusal their data actions make has to be made here too.
   */
  describe('AR aging, SLA breach rate and inventory value', () => {
    it('mounts each one for a viewer holding both of its permissions', async () => {
      for (const reportId of ['ar-aging', 'sla-breach', 'inventory-value']) {
        expect((await render(reportId)).props.selectedReportId).toBe(reportId);
      }
    });

    it('404s each one when either half of its permission pair is missing', async () => {
      const pairs = [
        ['ar-aging', 'billing:read'],
        ['sla-breach', 'ticket:read'],
        ['inventory-value', 'inventory:read'],
      ] as const;

      for (const [reportId, domainPermission] of pairs) {
        // Domain permission without reports:read.
        resolveSubjectMock.mockResolvedValue(subject({ grantedPermissions: new Set([domainPermission]) }));
        await expect(render(reportId), reportId).rejects.toBe(NOT_FOUND);

        // reports:read without the domain permission.
        resolveSubjectMock.mockResolvedValue(subject({ grantedPermissions: new Set(['reports:read']) }));
        await expect(render(reportId), reportId).rejects.toBe(NOT_FOUND);
      }
    });

    it('refuses all three on Essentials, including the standalone inventory page and sidebar', async () => {
      resolveSubjectMock.mockResolvedValue(subject({ tier: 'essentials' }));

      await expect(render('ar-aging')).rejects.toBe(NOT_FOUND);
      await expect(render('sla-breach')).rejects.toBe(NOT_FOUND);
      await expect(render('inventory-value')).rejects.toBe(NOT_FOUND);
      await expect(InventoryPage()).rejects.toBe(NOT_FOUND);
      expect(await canShowInventoryValue()).toBe(false);
      resolveSubjectMock.mockResolvedValue(subject({ tier: 'solo' }));
      expect(await canShowInventoryValue()).toBe(true);
      expect(await InventoryPage()).toBeTruthy();
      expect((await render('inventory-value')).props.selectedReportId).toBe('inventory-value');
    });

    it('404s all three for a portal session holding every permission', async () => {
      resolveSubjectMock.mockResolvedValue(subject({ userType: 'client' }));

      for (const reportId of ['ar-aging', 'sla-breach', 'inventory-value']) {
        await expect(render(reportId), reportId).rejects.toBe(NOT_FOUND);
      }
    });

    it('404s inventory value for a client-restricted viewer but still opens the other two', async () => {
      resolveSubjectMock.mockResolvedValue(subject({ narrowedResources: new Set(['client']) }));

      await expect(render('inventory-value')).rejects.toBe(NOT_FOUND);
      expect(await canShowInventoryValue()).toBe(false);
      resolveSubjectMock.mockResolvedValue(subject({ grantedPermissions: new Set(['inventory:read']) }));
      expect(await canShowInventoryValue()).toBe(false);
      resolveSubjectMock.mockResolvedValue(subject({ narrowedResources: new Set(['client']) }));
      // Receivables and tickets are client-owned, so these narrow to the viewer's clients instead.
      expect((await render('ar-aging')).props.selectedReportId).toBe('ar-aging');
      expect((await render('sla-breach')).props.selectedReportId).toBe('sla-breach');
    });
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

 it('opens the service summary with its client and window deep link', async () => {
   const element = await ReportPage({ params: Promise.resolve({ reportId: 'client-service-summary' }),
     searchParams: Promise.resolve({ clientId: '11111111-1111-4111-8111-111111111111', days: '90' }) });
   expect(element.props).toMatchObject({ initialClientId: '11111111-1111-4111-8111-111111111111', initialRangeDays: 90 });
 });
 it('refuses the service summary without client read or below Pro', async () => {
   resolveSubjectMock.mockResolvedValue(subject({ grantedPermissions: new Set(['reports:read']) }));
   await expect(render('client-service-summary')).rejects.toBe(NOT_FOUND);
   resolveSubjectMock.mockResolvedValue(subject({ tier: 'solo' }));
   await expect(render('client-service-summary')).rejects.toBe(NOT_FOUND);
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
