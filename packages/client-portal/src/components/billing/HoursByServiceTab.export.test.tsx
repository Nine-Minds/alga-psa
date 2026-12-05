/**
 * @vitest-environment jsdom
 */
import React from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import HoursByServiceTab from './HoursByServiceTab';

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
  PrintButton: () => <button type="button">Print</button>,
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

  it('heads the print region with the client and the selected range', () => {
    const { container } = render(
      <HoursByServiceTab
        hoursByService={rows as any}
        isHoursLoading={false}
        dateRange={{ startDate: '2026-03-01', endDate: '2026-03-31' }}
        handleDateRangeChange={() => undefined}
        clientName="Wonderland Widgets"
      />,
    );

    const printRegion = container.querySelector('.app-print-root');
    expect(printRegion).not.toBeNull();
    expect(printRegion!.textContent).toContain('Hours by Service');
    expect(printRegion!.textContent).toContain('Wonderland Widgets');
    expect(printRegion!.textContent).toContain('2026-03-01 to 2026-03-31');
    // The printed table carries every filtered row, not just the visible page.
    expect(printRegion!.querySelectorAll('tbody tr')).toHaveLength(2);
  });
});
