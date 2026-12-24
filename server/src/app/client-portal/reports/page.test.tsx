import { beforeEach, describe, expect, it, vi } from 'vitest';

const permsMock = vi.hoisted(() => vi.fn());
const notFoundMock = vi.hoisted(() =>
  vi.fn(() => {
    throw new Error('NEXT_NOT_FOUND');
  }),
);
const redirectMock = vi.hoisted(() =>
  vi.fn((href: string) => {
    throw new Error(`NEXT_REDIRECT:${href}`);
  }),
);

vi.mock('next/navigation', () => ({ notFound: notFoundMock, redirect: redirectMock }));
vi.mock('@alga-psa/client-portal/actions', () => ({
  checkClientPortalPermissions: (...a: unknown[]) => permsMock(...a),
}));
// The registry is real: which report the bare path opens is exactly the entry list the shell and
// the sidebar read, so stubbing it would prove nothing about what a viewer lands on.
vi.mock('@alga-psa/client-portal/components', async () => {
  const registry = await import('@alga-psa/client-portal/components/reports/clientPortalReports');
  return {
    ...registry,
    ClientReportsShell: (props: Record<string, unknown>) => props,
    ClientWarrantyReport: () => null,
    ClientAuditReportList: () => null,
    ClientAuditReportDetail: (props: Record<string, unknown>) => props,
    ServiceSummaryReport: (props: Record<string, unknown>) => props,
  };
});
vi.mock('@alga-psa/ui/lib/i18n/serverOnly', () => ({
  getServerTranslation: async () => ({ t: (_k: string, o: any) => o?.defaultValue }),
}));

import ClientPortalReportsPage from './page';
import ClientPortalWarrantyReportPage from './warranty/page';
import ClientPortalAuditReportsPage from './audits/page';
import ClientPortalAuditReportPage from './audits/[audit_id]/page';
import ClientPortalServiceSummaryPage from './service-summary/page';

const none = {
  hasWarrantyReportAccess: false,
  hasAuditReportAccess: false,
  hasServiceSummaryReportAccess: false,
};

/**
 * Each portal report is off until the MSP grants its permission to a portal
 * role. Hiding the nav item is presentation; these routes are the gate, so a
 * direct URL must 404 rather than render.
 */
describe('client portal report route guards', () => {
  beforeEach(() => {
    permsMock.mockReset();
    notFoundMock.mockClear();
    redirectMock.mockClear();
  });

  it('calls notFound() on the bare path when no report is granted', async () => {
    permsMock.mockResolvedValue(none);
    await expect(ClientPortalReportsPage()).rejects.toThrow('NEXT_NOT_FOUND');
    expect(notFoundMock).toHaveBeenCalled();
    expect(redirectMock).not.toHaveBeenCalled();
  });

  it('opens the first report the viewer holds, not a fixed one', async () => {
    permsMock.mockResolvedValue({ ...none, hasAuditReportAccess: true });
    await expect(ClientPortalReportsPage()).rejects.toThrow('NEXT_REDIRECT:/client-portal/reports/audits');
    expect(notFoundMock).not.toHaveBeenCalled();

    redirectMock.mockClear();
    permsMock.mockResolvedValue({ hasWarrantyReportAccess: true, hasAuditReportAccess: true });
    await expect(ClientPortalReportsPage()).rejects.toThrow('NEXT_REDIRECT:/client-portal/reports/warranty');
  });

  it('gates the warranty route on warranty_report:read alone', async () => {
    permsMock.mockResolvedValue({ ...none, hasAuditReportAccess: true });
    await expect(ClientPortalWarrantyReportPage()).rejects.toThrow('NEXT_NOT_FOUND');

    notFoundMock.mockClear();
    permsMock.mockResolvedValue({ ...none, hasWarrantyReportAccess: true });
    const page: any = await ClientPortalWarrantyReportPage();
    expect(page).toBeTruthy();
    expect(notFoundMock).not.toHaveBeenCalled();
    // The shell is handed both switches, so the side list names only the granted reports.
    expect(page.props.selectedKey).toBe('warranty');
    expect(page.props.hasWarrantyReportAccess).toBe(true);
    expect(page.props.hasAuditReportAccess).toBe(false);
  });

  it('gates both audit routes on audit_report:read alone', async () => {
    permsMock.mockResolvedValue({ ...none, hasWarrantyReportAccess: true });
    await expect(ClientPortalAuditReportsPage()).rejects.toThrow('NEXT_NOT_FOUND');
    await expect(
      ClientPortalAuditReportPage({ params: Promise.resolve({ audit_id: 'au-1' }) }),
    ).rejects.toThrow('NEXT_NOT_FOUND');

    notFoundMock.mockClear();
    permsMock.mockResolvedValue({ ...none, hasAuditReportAccess: true });
    const list: any = await ClientPortalAuditReportsPage();
    expect(list.props.selectedKey).toBe('audits');
    const detail: any = await ClientPortalAuditReportPage({
      params: Promise.resolve({ audit_id: 'au-1' }),
    });
    expect(detail.props.selectedKey).toBe('audits');
    expect(detail.props.children.props.auditId).toBe('au-1');
    expect(notFoundMock).not.toHaveBeenCalled();
  });

  it('gates the service summary route on its own access flag and keeps the custom window', async () => {
    const query = { from: '2026-09-01', to: '2026-09-30' };
    permsMock.mockResolvedValue({ ...none, hasWarrantyReportAccess: true, hasAuditReportAccess: true });
    await expect(ClientPortalServiceSummaryPage({ searchParams: Promise.resolve(query) }))
      .rejects.toThrow('NEXT_NOT_FOUND');

    permsMock.mockResolvedValue({ ...none, hasServiceSummaryReportAccess: true });
    await expect(ClientPortalReportsPage())
      .rejects.toThrow('NEXT_REDIRECT:/client-portal/reports/service-summary');
    const page: any = await ClientPortalServiceSummaryPage({ searchParams: Promise.resolve(query) });
    expect(page.props).toMatchObject({
      hasWarrantyReportAccess: false,
      hasServiceSummaryReportAccess: true,
      initialRange: query,
    });
    const preset: any = await ClientPortalServiceSummaryPage({ searchParams: Promise.resolve({ days: '7' }) });
    expect(preset.props.initialRange).toBe(7);
  });
});
