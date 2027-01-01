/**
 * @vitest-environment jsdom
 *
 * The portal billing surfaces, rendered the way BillingOverview renders them:
 * `usePortalDateFormatter` called inside a DateFormatProvider and its
 * `formatDate` handed down as the prop every tab, dialog and print region
 * already takes. The country here writes day first (GB), so an assertion that
 * still reads month-first would mean the provider is being ignored.
 */
import React from 'react';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DateFormatProvider } from '@alga-psa/ui/lib';
import { usePortalDateFormatter } from './usePortalDateFormatter';
import InvoicesTab from './InvoicesTab';
import { BillingSegmentsTab } from './BillingSegmentsTab';
import UsageMetricsTab from './UsageMetricsTab';
import type {
  PortalSegmentChargeRow,
  PortalSegmentSpend,
} from '../../actions/client-portal-actions/client-billing-segments';

const mocks = vi.hoisted(() => ({
  getClientInvoices: vi.fn(),
  getInvoiceAutopayContexts: vi.fn(),
  getPortalSpendByBillingProfile: vi.fn(),
  getPortalChargesForBillingProfile: vi.fn(),
}));

// The real useFormatters stays: it is what reads the country out of
// DateFormatProvider. Only translation is pinned, so the assertions below read
// the default English strings instead of a loaded namespace.
vi.mock('@alga-psa/ui/lib/i18n/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/ui/lib/i18n/client')>()),
  useTranslation: () => ({
    t: (key: string, options?: string | ({ defaultValue?: string } & Record<string, unknown>)) => {
      if (typeof options === 'string') return options;
      const text = options?.defaultValue ?? key;
      return text.replace(/\{\{(\w+)\}\}/g, (_match, name) => String(options?.[name] ?? ''));
    },
  }),
}));

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
}));
vi.mock('@alga-psa/ui/hooks/useFeatureFlag', () => ({
  useFeatureFlag: () => ({ enabled: false, loading: false, error: null, resolved: true }),
}));
vi.mock('@alga-psa/client-portal/actions', () => ({
  getClientInvoices: mocks.getClientInvoices,
  downloadClientInvoicePdf: vi.fn(),
  sendClientInvoiceEmail: vi.fn(),
}));
vi.mock('@alga-psa/billing/actions/paymentActions', () => ({
  getInvoiceAutopayContexts: mocks.getInvoiceAutopayContexts,
}));
vi.mock('../../actions/client-portal-actions/client-billing-segments', () => ({
  getPortalSpendByBillingProfile: mocks.getPortalSpendByBillingProfile,
  getPortalChargesForBillingProfile: mocks.getPortalChargesForBillingProfile,
}));
vi.mock('./ClientInvoicePreview', () => ({ default: () => null }));
vi.mock('./BucketUsageHistoryChart', () => ({ default: () => <div>chart</div> }));

vi.mock('@alga-psa/ui/components/Button', () => ({
  Button: ({ children, ...props }: any) => <button type="button" {...props}>{children}</button>,
}));
vi.mock('@alga-psa/ui/components/Card', () => ({
  Card: ({ children }: any) => <div>{children}</div>,
  CardHeader: ({ children }: any) => <div>{children}</div>,
  CardTitle: ({ children }: any) => <div>{children}</div>,
  CardContent: ({ children }: any) => <div>{children}</div>,
}));
vi.mock('@alga-psa/ui/components/Skeleton', () => ({ Skeleton: () => <div>Loading</div> }));
vi.mock('@alga-psa/ui/components/Badge', () => ({ Badge: ({ children }: any) => <span>{children}</span> }));
vi.mock('@alga-psa/ui/components/Label', () => ({ Label: ({ children }: any) => <label>{children}</label> }));
vi.mock('@alga-psa/ui/components/PrintButton', () => ({
  PrintButton: ({ disabled }: any) => <button type="button" disabled={disabled}>Print</button>,
}));
vi.mock('@alga-psa/ui/components/DatePicker', () => ({
  DatePicker: ({ label }: { label: string }) => <button type="button">{label}</button>,
}));
vi.mock('@alga-psa/ui/components/CustomSelect', () => ({
  __esModule: true,
  default: ({ value, onValueChange, options }: any) => (
    <select value={value} onChange={(event) => onValueChange(event.target.value)}>
      {options.map((option: any) => (
        <option key={option.value} value={option.value}>{option.label}</option>
      ))}
    </select>
  ),
}));
vi.mock('@alga-psa/ui/components/DropdownMenu', () => ({
  DropdownMenu: ({ children }: any) => <>{children}</>,
  DropdownMenuTrigger: ({ children }: any) => <>{children}</>,
  DropdownMenuContent: ({ children }: any) => <>{children}</>,
  DropdownMenuItem: ({ children }: any) => <div>{children}</div>,
}));
vi.mock('@alga-psa/ui/components/DataTable', () => ({
  DataTable: ({ data, columns }: any) => (
    <table>
      <tbody>
        {(Array.isArray(data) ? data : []).map((record: any, index: number) => (
          <tr key={record.invoice_id ?? record.service_id ?? index}>
            {columns.map((column: any) => (
              <td key={column.dataIndex}>
                {column.render ? column.render(record[column.dataIndex], record) : record[column.dataIndex]}
              </td>
            ))}
          </tr>
        ))}
      </tbody>
    </table>
  ),
}));

/** The seam BillingOverview uses: hook inside the provider, result as a prop. */
function WithPortalDates({ children }: { children: (formatDate: (value: any) => string) => React.ReactNode }) {
  const { formatDate } = usePortalDateFormatter();
  return <>{children(formatDate)}</>;
}

function renderDayFirst(children: (formatDate: (value: any) => string) => React.ReactNode) {
  return render(
    <DateFormatProvider countryCode="GB">
      <WithPortalDates>{children}</WithPortalDates>
    </DateFormatProvider>,
  );
}

const spend: PortalSegmentSpend = {
  organizationTotal: 30000,
  currencyCode: 'USD',
  periodStart: '2026-01-10',
  periodEnd: '2026-11-10',
  rows: [
    { billingProfileId: 'p-a', name: 'Alpha Division', netAmount: 10000, taxAmount: 0, total: 10000, chargeCount: 1 },
    { billingProfileId: 'p-b', name: 'Beta Division', netAmount: 20000, taxAmount: 0, total: 20000, chargeCount: 1 },
  ],
};

const charges: PortalSegmentChargeRow[] = [];

beforeEach(() => {
  mocks.getClientInvoices.mockResolvedValue([
    {
      invoice_id: 'inv-1', invoice_number: 'INV-001', finalized_at: '2026-11-10',
      invoice_date: '2026-11-10', total: 1000, currencyCode: 'USD', credit_applied: 0,
      invoice_type: 'standard',
    },
  ]);
  mocks.getInvoiceAutopayContexts.mockResolvedValue({});
  mocks.getPortalSpendByBillingProfile.mockResolvedValue(spend);
  mocks.getPortalChargesForBillingProfile.mockResolvedValue(charges);
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('portal billing dates follow the client country', () => {
  it('writes the invoices list date day first', async () => {
    renderDayFirst((formatDate) => (
      <InvoicesTab formatCurrency={(amount) => `$${amount}`} formatDate={formatDate} />
    ));

    expect(await screen.findByText('INV-001')).toBeInTheDocument();
    expect(screen.getByText('10/11/2026')).toBeInTheDocument();
    expect(screen.queryByText('11/10/2026')).toBeNull();
  });

  it('writes the segments period label day first on screen and in print', async () => {
    // The tab derives its own last-twelve-months window from the clock, so pin
    // it: 2026-11-15 gives 2025-12-01 → 2026-12-01.
    vi.useFakeTimers({ toFake: ['Date'], shouldAdvanceTime: true });
    vi.setSystemTime(new Date('2026-11-15T12:00:00Z'));
    try {
      const { container } = renderDayFirst((formatDate) => (
        <BillingSegmentsTab
          formatCurrency={(minorUnits, code) => `${(minorUnits / 100).toFixed(2)} ${code ?? ''}`.trim()}
          formatDate={formatDate}
          portalCurrencyCode="USD"
          clientName="Wonderland Widgets"
        />
      ));

      await waitFor(() => expect(screen.queryAllByText('Alpha Division').length).toBeGreaterThan(0));

      // A screen and its print view always read the same way.
      expect(screen.getAllByText('01/12/2025 to 01/12/2026').length).toBeGreaterThan(0);
      const printRegion = container.querySelector('.app-print-root');
      expect(printRegion!.textContent).toContain('01/12/2025 to 01/12/2026');
      expect(printRegion!.textContent).not.toContain('2025-12-01');
    } finally {
      vi.useRealTimers();
    }
  });

  it('heads the usage print region with a day-first range', () => {
    const { container } = renderDayFirst((formatDate) => (
      <UsageMetricsTab
        usageMetrics={[]}
        isUsageMetricsLoading={false}
        bucketUsageHistory={[]}
        dateRange={{ startDate: '2026-01-10', endDate: '2026-11-10' }}
        handleDateRangeChange={() => undefined}
        clientName="Wonderland Widgets"
        formatDate={formatDate}
      />
    ));

    const printRegion = container.querySelector('.app-print-root');
    expect(printRegion!.textContent).toContain('10/01/2026 to 10/11/2026');
    expect(printRegion!.textContent).not.toContain('2026-01-10');
  });

  it('falls back to the fixed system shape with no provider above it', async () => {
    render(
      <WithPortalDates>
        {(formatDate) => <InvoicesTab formatCurrency={(amount) => `$${amount}`} formatDate={formatDate} />}
      </WithPortalDates>,
    );

    expect(await screen.findByText('INV-001')).toBeInTheDocument();
    expect(screen.getByText('11/10/2026')).toBeInTheDocument();
  });
});
