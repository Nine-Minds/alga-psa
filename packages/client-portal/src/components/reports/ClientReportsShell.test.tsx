/**
 * @vitest-environment jsdom
 */
import React from 'react';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';

const downloads = vi.hoisted(() => [] as string[]);

vi.mock('next/link', () => ({
  default: ({ children, ...rest }: any) => <a {...rest}>{children}</a>,
}));
vi.mock('@alga-psa/ui/lib/i18n/client', () => ({
  useTranslation: () => ({
    t: (key: string, options?: Record<string, any>) => options?.defaultValue ?? key,
  }),
}));
vi.mock('@alga-psa/ui/lib/csv', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@alga-psa/ui/lib/csv')>();
  return {
    ...actual,
    downloadCsv: (document_: { filename: string }) => downloads.push(document_.filename),
  };
});

import { ClientReportsShell } from './ClientReportsShell';
import { useRegisterReportCsv } from '@alga-psa/ui/lib/reportCsv';

/**
 * Deliberately hands over a fresh closure on every render — the easy mistake in a report component,
 * and the one that used to spin the shell: register, re-render, register again. The shell keeps the
 * builder in a ref, so this settles.
 */
function ReportWithCsv({ print = true }: { print?: boolean }) {
  useRegisterReportCsv(() => ({ filename: 'a-report', sections: [{ rows: [['x']] }] }));
  return print ? <div className="app-print-root">printable</div> : <p>no print region</p>;
}

describe('ClientReportsShell', () => {
  afterEach(() => {
    cleanup();
    downloads.length = 0;
  });

  it('lists only the reports this viewer holds, marking the open one', () => {
    const { container } = render(
      <ClientReportsShell selectedKey="warranty" hasWarrantyReportAccess hasAuditReportAccess={false}>
        <p>report body</p>
      </ClientReportsShell>,
    );

    const warranty = container.querySelector('#client-reports-select-warranty');
    expect(warranty).toBeTruthy();
    expect(warranty?.getAttribute('aria-current')).toBe('page');
    // A report this viewer was not granted is not named anywhere on the page.
    expect(container.querySelector('#client-reports-select-audits')).toBeNull();
    expect(screen.queryByText('Site audits')).toBeNull();
    expect(screen.getByText('report body')).toBeTruthy();
  });

  it('lists both reports when both are granted, with the other one a link away', () => {
    const { container } = render(
      <ClientReportsShell selectedKey="audits" hasWarrantyReportAccess hasAuditReportAccess>
        <p>report body</p>
      </ClientReportsShell>,
    );

    expect(container.querySelector('#client-reports-select-warranty')?.getAttribute('href')).toBe(
      '/client-portal/reports/warranty',
    );
    expect(container.querySelector('#client-reports-select-audits')?.getAttribute('aria-current')).toBe('page');
  });

  it('lists the service summary beside the other reports only when it is granted', () => {
    const { container, rerender } = render(
      <ClientReportsShell selectedKey="service-summary" hasWarrantyReportAccess hasServiceSummaryReportAccess>
        <p>report body</p>
      </ClientReportsShell>,
    );
    const link = container.querySelector('#client-reports-select-service-summary');
    expect(link?.getAttribute('href')).toBe('/client-portal/reports/service-summary');
    expect(link?.getAttribute('aria-current')).toBe('page');
    expect(container.querySelector('#client-reports-select-warranty')).toBeTruthy();

    rerender(
      <ClientReportsShell selectedKey="warranty" hasWarrantyReportAccess>
        <p>report body</p>
      </ClientReportsShell>,
    );
    expect(container.querySelector('#client-reports-select-service-summary')).toBeNull();
  });

  it('exports the payload the open report registered, and nothing before then', async () => {
    const { container, rerender } = render(
      <ClientReportsShell selectedKey="warranty" hasWarrantyReportAccess>
        <p>still loading</p>
      </ClientReportsShell>,
    );

    // Nothing registered yet: there is no path from the button to data the server has not agreed to.
    const button = container.querySelector('#client-reports-export-button') as HTMLButtonElement;
    expect(button.disabled).toBe(true);

    rerender(
      <ClientReportsShell selectedKey="warranty" hasWarrantyReportAccess>
        <ReportWithCsv />
      </ClientReportsShell>,
    );

    await waitFor(() =>
      expect((container.querySelector('#client-reports-export-button') as HTMLButtonElement).disabled).toBe(false),
    );
    await userEvent.click(container.querySelector('#client-reports-export-button') as Element);
    expect(downloads).toEqual(['a-report']);
  });

  it('offers Print only once the open report has a print region to print', async () => {
    const { container, rerender } = render(
      <ClientReportsShell selectedKey="warranty" hasWarrantyReportAccess>
        <ReportWithCsv print={false} />
      </ClientReportsShell>,
    );

    // The print stylesheet keeps nothing outside a print region, so Print here would hand the
    // reader a blank sheet.
    expect((container.querySelector('#client-reports-print-button') as HTMLButtonElement).disabled).toBe(true);

    rerender(
      <ClientReportsShell selectedKey="warranty" hasWarrantyReportAccess>
        <ReportWithCsv />
      </ClientReportsShell>,
    );

    await waitFor(() =>
      expect((container.querySelector('#client-reports-print-button') as HTMLButtonElement).disabled).toBe(false),
    );
  });
});
