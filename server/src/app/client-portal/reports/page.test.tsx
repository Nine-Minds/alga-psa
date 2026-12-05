import { beforeEach, describe, expect, it, vi } from 'vitest';

const permsMock = vi.hoisted(() => vi.fn());
const notFoundMock = vi.hoisted(() =>
  vi.fn(() => {
    throw new Error('NEXT_NOT_FOUND');
  }),
);

vi.mock('next/navigation', () => ({ notFound: notFoundMock }));
vi.mock('@alga-psa/client-portal/actions', () => ({
  checkClientPortalPermissions: (...a: unknown[]) => permsMock(...a),
}));
vi.mock('@alga-psa/client-portal/components', () => ({
  ClientReportsPage: (props: Record<string, unknown>) => props,
  ClientWarrantyReport: () => null,
  ClientAuditReportList: () => null,
  ClientAuditReportDetail: (props: Record<string, unknown>) => props,
}));
vi.mock('@alga-psa/ui/lib/i18n/serverOnly', () => ({
  getServerTranslation: async () => ({ t: (_k: string, o: any) => o?.defaultValue }),
}));

import ClientPortalReportsPage from './page';
import ClientPortalWarrantyReportPage from './warranty/page';
import ClientPortalAuditReportsPage from './audits/page';
import ClientPortalAuditReportPage from './audits/[audit_id]/page';

const none = {
  hasWarrantyReportAccess: false,
  hasAuditReportAccess: false,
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
  });

  it('calls notFound() on the landing page when neither report is granted', async () => {
    permsMock.mockResolvedValue(none);
    await expect(ClientPortalReportsPage()).rejects.toThrow('NEXT_NOT_FOUND');
    expect(notFoundMock).toHaveBeenCalled();
  });

  it('renders the landing page with either report granted, and passes the flags through', async () => {
    permsMock.mockResolvedValue({ ...none, hasAuditReportAccess: true });
    const el: any = await ClientPortalReportsPage();
    expect(notFoundMock).not.toHaveBeenCalled();
    expect(el.props.hasAuditReportAccess).toBe(true);
    expect(el.props.hasWarrantyReportAccess).toBe(false);
  });

  it('gates the warranty route on warranty_report:read alone', async () => {
    permsMock.mockResolvedValue({ ...none, hasAuditReportAccess: true });
    await expect(ClientPortalWarrantyReportPage()).rejects.toThrow('NEXT_NOT_FOUND');

    notFoundMock.mockClear();
    permsMock.mockResolvedValue({ ...none, hasWarrantyReportAccess: true });
    expect(await ClientPortalWarrantyReportPage()).toBeTruthy();
    expect(notFoundMock).not.toHaveBeenCalled();
  });

  it('gates both audit routes on audit_report:read alone', async () => {
    permsMock.mockResolvedValue({ ...none, hasWarrantyReportAccess: true });
    await expect(ClientPortalAuditReportsPage()).rejects.toThrow('NEXT_NOT_FOUND');
    await expect(
      ClientPortalAuditReportPage({ params: Promise.resolve({ audit_id: 'au-1' }) }),
    ).rejects.toThrow('NEXT_NOT_FOUND');

    notFoundMock.mockClear();
    permsMock.mockResolvedValue({ ...none, hasAuditReportAccess: true });
    expect(await ClientPortalAuditReportsPage()).toBeTruthy();
    const detail: any = await ClientPortalAuditReportPage({
      params: Promise.resolve({ audit_id: 'au-1' }),
    });
    expect(detail.props.auditId).toBe('au-1');
    expect(notFoundMock).not.toHaveBeenCalled();
  });
});
