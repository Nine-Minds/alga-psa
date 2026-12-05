/**
 * @vitest-environment jsdom
 */
import React from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import HoursByServiceTab from './HoursByServiceTab';
import { formatPortalCalendarDate } from './formatPortalCalendarDate';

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
  DataTable: ({ data, columns }: any) => (
    <table>
      <tbody>
        {data.map((record: any) => (
          <tr key={record.service_id}>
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

const rows = [
  { service_id: 's1', service_name: 'Managed Backup', service_type_name: 'Recurring', total_duration: 150 },
  { service_id: 's2', service_name: 'Support, after hours', service_type_name: null, total_duration: 45 },
];

// A click on a real anchor would make jsdom complain about navigation, and the
// blob URL is where the file contents actually live, so capture both.
let downloads: Array<{ filename: string; body: string }> = [];
let blobBodies: string[] = [];

beforeEach(() => {
  downloads = [];
  blobBodies = [];
  vi.spyOn(URL, 'createObjectURL').mockImplementation((blob: Blob) => {
    const index = blobBodies.length;
    blobBodies.push((blob as any).__body ?? '');
    return `blob:usage-${index}`;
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
    const index = Number(this.href.replace('blob:usage-', ''));
    downloads.push({ filename: this.getAttribute('download') ?? '', body: blobBodies[index] });
  });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('HoursByServiceTab export', () => {
  it('exports the selected date range and exactly the rows on screen', () => {
    render(
      <HoursByServiceTab
        hoursByService={rows as any}
        isHoursLoading={false}
        dateRange={{ startDate: '2026-03-01', endDate: '2026-03-31' }}
        handleDateRangeChange={() => undefined}
        clientName="Wonderland Widgets"
      />,
    );

    fireEvent.click(screen.getByText('Export CSV'));

    expect(downloads).toHaveLength(1);
    expect(downloads[0].filename).toBe('hours-by-service-2026-03-01-to-2026-03-31.csv');
    expect(downloads[0].body).toBe(
      ['Service,Service Type,Hours', 'Managed Backup,Recurring,2.50', '"Support, after hours",N/A,0.75'].join('\n'),
    );
  });

  it('exports every filtered row, not just the page on screen', () => {
    // pageSize is 10, so rows 11 and 12 are off the visible page; the filter is
    // the selection, the pagination is only a reading aid.
    const manyRows = Array.from({ length: 12 }, (_, index) => ({
      service_id: `s${index}`,
      service_name: `Service ${index}`,
      service_type_name: 'Recurring',
      total_duration: 60,
    }));

    render(
      <HoursByServiceTab
        hoursByService={manyRows as any}
        isHoursLoading={false}
        dateRange={{ startDate: '2026-03-01', endDate: '2026-03-31' }}
        handleDateRangeChange={() => undefined}
        clientName="Wonderland Widgets"
      />,
    );

    fireEvent.click(screen.getByText('Export CSV'));

    const body = downloads[0].body.split('\n');
    expect(body).toHaveLength(13);
    expect(body[12]).toBe('Service 11,Recurring,1.00');
  });

  it('follows the date range when the filter moves', () => {
    const { rerender } = render(
      <HoursByServiceTab
        hoursByService={rows as any}
        isHoursLoading={false}
        dateRange={{ startDate: '2026-03-01', endDate: '2026-03-31' }}
        handleDateRangeChange={() => undefined}
        clientName="Wonderland Widgets"
      />,
    );

    rerender(
      <HoursByServiceTab
        hoursByService={[rows[0]] as any}
        isHoursLoading={false}
        dateRange={{ startDate: '2026-04-01', endDate: '2026-04-30' }}
        handleDateRangeChange={() => undefined}
        clientName="Wonderland Widgets"
      />,
    );

    fireEvent.click(screen.getByText('Export CSV'));

    expect(downloads[0].filename).toBe('hours-by-service-2026-04-01-to-2026-04-30.csv');
    expect(downloads[0].body).toBe(['Service,Service Type,Hours', 'Managed Backup,Recurring,2.50'].join('\n'));
  });

  it('waits for the rows a new range describes before exporting', () => {
    // The refetch is in flight: the table is a skeleton and the rows still in
    // memory belong to the old range, so a file named for the new one would
    // date them wrong.
    render(
      <HoursByServiceTab
        hoursByService={rows as any}
        isHoursLoading
        dateRange={{ startDate: '2026-04-01', endDate: '2026-04-30' }}
        handleDateRangeChange={() => undefined}
        clientName="Wonderland Widgets"
      />,
    );

    const csvButton = screen.getByText('Export CSV');
    expect(csvButton).toBeDisabled();
    expect(screen.getByText('Print')).toBeDisabled();

    fireEvent.click(csvButton);
    expect(downloads).toHaveLength(0);
  });

  it('heads the print region with the client and the selected range, in the portal date format', () => {
    const { container } = render(
      <HoursByServiceTab
        hoursByService={rows as any}
        isHoursLoading={false}
        dateRange={{ startDate: '2026-03-01', endDate: '2026-03-31' }}
        handleDateRangeChange={() => undefined}
        clientName="Wonderland Widgets"
        formatDate={formatPortalCalendarDate}
      />,
    );

    const printRegion = container.querySelector('.app-print-root');
    expect(printRegion).not.toBeNull();
    expect(printRegion!.textContent).toContain('Hours by Service');
    expect(printRegion!.textContent).toContain('Wonderland Widgets');
    // A printed header reads dates the way the rest of the portal writes them,
    // as the segments tab already does — not as raw ISO.
    expect(printRegion!.textContent).toContain('March 1, 2026 to March 31, 2026');
    expect(printRegion!.textContent).not.toContain('2026-03-01');
    // The printed table carries every filtered row, not just the visible page.
    expect(printRegion!.querySelectorAll('tbody tr')).toHaveLength(2);
  });
});
