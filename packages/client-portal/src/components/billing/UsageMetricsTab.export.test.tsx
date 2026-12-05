/**
 * @vitest-environment jsdom
 */
import React from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import UsageMetricsTab from './UsageMetricsTab';

vi.mock('@alga-psa/ui/lib/i18n/client', () => ({
  useTranslation: () => ({
    t: (key: string, options?: { defaultValue?: string } & Record<string, string>) => {
      const text = options?.defaultValue ?? key;
      return text.replace(/\{\{(\w+)\}\}/g, (_match, name) => String(options?.[name] ?? ''));
    },
  }),
}));
vi.mock('@alga-psa/ui/components/Button', () => ({
  Button: ({ children, ...props }: any) => <button {...props}>{children}</button>,
}));
vi.mock('@alga-psa/ui/components/DatePicker', () => ({ DatePicker: () => <input /> }));
vi.mock('@alga-psa/ui/lib/dateInput', () => ({ dateFromString: () => undefined, dateToString: () => '' }));
vi.mock('@alga-psa/ui/components/Card', () => ({
  Card: ({ children }: any) => <div>{children}</div>,
  CardHeader: ({ children }: any) => <div>{children}</div>,
  CardTitle: ({ children }: any) => <div>{children}</div>,
  CardContent: ({ children }: any) => <div>{children}</div>,
}));
vi.mock('@alga-psa/ui/components/Skeleton', () => ({ Skeleton: () => <div>Loading</div> }));
vi.mock('@alga-psa/ui/components/PrintButton', () => ({
  PrintButton: ({ disabled }: any) => (
    <button type="button" disabled={disabled}>
      Print
    </button>
  ),
}));
vi.mock('@alga-psa/ui/components/DataTable', () => ({
  DataTable: ({ data }: any) => <table><tbody>{data.map((record: any) => <tr key={record.service_id} />)}</tbody></table>,
}));
vi.mock('./BucketUsageHistoryChart', () => ({ default: () => <div>chart</div> }));

const usageMetrics = [
  { service_id: 's1', service_name: 'Backup storage', unit_of_measure: 'GB', total_quantity: 12.5 },
  { service_id: 's2', service_name: 'Email, archived', unit_of_measure: null, total_quantity: 3 },
];

const bucketUsageHistory = [
  {
    service_id: 'b1',
    service_name: 'Support block',
    history: [
      { period_start: '2026-02-01', period_end: '2026-02-28', percentage_used: 50, hours_used: 5, hours_total: 10 },
      { period_start: '2026-01-01', period_end: '2026-01-31', percentage_used: 80, hours_used: 8, hours_total: 10 },
    ],
  },
];

let downloads: Array<{ filename: string; body: string }> = [];
let blobBodies: string[] = [];

function renderTab(overrides: Record<string, unknown> = {}) {
  return render(
    <UsageMetricsTab
      usageMetrics={usageMetrics as any}
      isUsageMetricsLoading={false}
      bucketUsageHistory={bucketUsageHistory}
      dateRange={{ startDate: '2026-03-01', endDate: '2026-03-31' }}
      handleDateRangeChange={() => undefined}
      clientName="Wonderland Widgets"
      {...overrides}
    />,
  );
}

beforeEach(() => {
  downloads = [];
  blobBodies = [];
  vi.spyOn(URL, 'createObjectURL').mockImplementation((blob: Blob) => {
    const index = blobBodies.length;
    blobBodies.push((blob as any).__body ?? '');
    return `blob:usage-metrics-${index}`;
  });
  vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined);
  const RealBlob = globalThis.Blob;
  vi.stubGlobal(
    'Blob',
    class extends RealBlob {
      __body: string;
      constructor(parts: BlobPart[], options?: BlobPropertyBag) {
        super(parts, options);
        this.__body = parts.map(String).join('');
      }
    },
  );
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
    const index = Number(this.href.replace('blob:usage-metrics-', ''));
    downloads.push({ filename: this.getAttribute('download') ?? '', body: blobBodies[index] });
  });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('UsageMetricsTab export', () => {
  it('exports the shown range, the usage rows and the history oldest-first', () => {
    renderTab();

    fireEvent.click(screen.getByText('Export CSV'));

    expect(downloads).toHaveLength(1);
    expect(downloads[0].filename).toBe('usage-metrics-2026-03-01-to-2026-03-31.csv');
    expect(downloads[0].body.split('\n')).toEqual([
      'Usage Metrics',
      'Service,Unit of Measure,Quantity',
      'Backup storage,GB,12.50',
      '"Email, archived",N/A,3.00',
      '',
      'Bucket Hours Usage History',
      'Service,Period start,Period end,Hours used,Hours total,% used',
      'Support block,2026-01-01,2026-01-31,8.00,10.00,80',
      'Support block,2026-02-01,2026-02-28,5.00,10.00,50',
    ]);
  });

  it('waits for the rows a new range describes before exporting', () => {
    // The refetch is in flight: the table is a skeleton and the rows in memory
    // still belong to the old range, so neither the file nor the printed header
    // may date them to the new one.
    renderTab({ isUsageMetricsLoading: true, dateRange: { startDate: '2026-04-01', endDate: '2026-04-30' } });

    const csvButton = screen.getByText('Export CSV');
    expect(csvButton).toBeDisabled();
    expect(screen.getByText('Print')).toBeDisabled();

    fireEvent.click(csvButton);
    expect(downloads).toHaveLength(0);
  });

  it('waits for the bucket history the chart section is still drawing', () => {
    renderTab({ isBucketHistoryLoading: true });

    expect(screen.getByText('Export CSV')).toBeDisabled();
    expect(screen.getByText('Print')).toBeDisabled();
  });
});
