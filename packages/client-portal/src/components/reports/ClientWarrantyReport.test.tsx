/**
 * @vitest-environment jsdom
 */
import React from 'react';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { toCsv } from '@alga-psa/ui/lib/csv';

const reportMock = vi.hoisted(() => vi.fn());

vi.mock('@alga-psa/client-portal/actions', () => ({
  getClientWarrantyReport: (...args: unknown[]) => reportMock(...args),
}));
vi.mock('@alga-psa/ui/lib/i18n/client', () => ({
  useTranslation: () => ({
    t: (key: string, options?: Record<string, any>) => {
      const template = options?.defaultValue ?? key;
      if (typeof template !== 'string' || !options) return template;
      return template.replace(/\{\{(\w+)\}\}/g, (match, token) =>
        options[token] === undefined ? match : String(options[token]),
      );
    },
  }),
  useFormatters: () => ({ formatCalendarDate: (day: string) => day }),
}));
// The shared table is covered by its own suite; here it stands in as the rows it would paint, run
// through this report's own column renderers so the cells are the ones the reader sees.
vi.mock('@alga-psa/ui/components/DataTable', () => ({
  DataTable: ({ id, data, columns }: any) => (
    <table id={id}>
      <tbody>
        {data.map((row: any, index: number) => (
          <tr key={index}>
            {columns.map((column: any, cell: number) => (
              <td key={cell}>
                {column.render
                  ? column.render(row[column.dataIndex as string], row, index)
                  : String(row[column.dataIndex as string] ?? '')}
              </td>
            ))}
          </tr>
        ))}
      </tbody>
    </table>
  ),
}));

import { buildWarrantyCsv, ClientWarrantyReport } from './ClientWarrantyReport';

const t = (key: string, options?: Record<string, any>) => {
  const template = options?.defaultValue ?? key;
  if (typeof template !== 'string' || !options) return template;
  return template.replace(/\{\{(\w+)\}\}/g, (match, token) =>
    options[token] === undefined ? match : String(options[token]),
  );
};

function device(overrides: Record<string, unknown> = {}) {
  return {
    asset_id: 'a1',
    name: 'Emerald Workstation',
    asset_type: 'workstation',
    serial_number: 'OZ-1234',
    asset_tag: 'TAG-1',
    status: 'active',
    location: 'Throne Room',
    warranty_end_date: '2026-12-20',
    days_remaining: 16,
    bucket: 'd30',
    ...overrides,
  };
}

function report(rows: any[], withoutWarranty = 0, overrides: Record<string, unknown> = {}) {
  const order = ['expired', 'd30', 'd60', 'd90', 'y1', 'm18', 'later'];
  return {
    as_of: '2026-12-04',
    total: rows.length,
    without_warranty: withoutWarranty,
    buckets: order.map((bucket) => {
      const inBucket = rows.filter((row) => row.bucket === bucket);
      return { bucket, count: inBucket.length, rows: inBucket };
    }),
    truncated: false,
    ...overrides,
  } as any;
}

describe('ClientWarrantyReport', () => {
  beforeEach(() => {
    reportMock.mockReset();
  });
  afterEach(cleanup);

  it('renders a device with its time-remaining group and a localized type', async () => {
    reportMock.mockResolvedValue(report([device()]));

    const { container } = render(<ClientWarrantyReport />);

    expect(await screen.findAllByText('Emerald Workstation')).not.toHaveLength(0);
    expect(container.querySelector('#client-warranty-report-table')).toBeTruthy();
    expect(screen.getAllByText('Within 30 days').length).toBeGreaterThan(0);
    expect(screen.getAllByText('OZ-1234 / TAG-1').length).toBeGreaterThan(0);
    // The registry slug never reaches the screen.
    expect(screen.queryByText('workstation')).toBeNull();
    // The day the buckets were measured from, which the report is only true as of.
    expect(container.querySelector('#client-warranty-report-as-of')?.textContent).toContain('2026-12-04');
  });

  it('breaks the fleet down over the whole scale, empty groups included', async () => {
    reportMock.mockResolvedValue(
      report([device({ bucket: 'expired', asset_id: 'a0', name: 'Rusted Server', days_remaining: -12 }), device()], 3),
    );

    const { container } = render(<ClientWarrantyReport />);

    await waitFor(() => expect(container.querySelector('#client-warranty-report-bucket-expired')).toBeTruthy());
    // Every bucket of the shared spec, so a reader can see what was asked rather than
    // guessing which groups were left out — the same scale the MSP report shows.
    const groups = Array.from(container.querySelectorAll('[id^="client-warranty-report-bucket-"]')).map(
      (node) => node.id.replace('client-warranty-report-bucket-', ''),
    );
    expect(groups).toEqual(['expired', 'd30', 'd60', 'd90', 'y1', 'm18', 'later']);
    expect(screen.getAllByText('No warranty date on file').length).toBeGreaterThan(0);
    expect(screen.getAllByText('3').length).toBeGreaterThan(0);
  });

  it('says so when nothing has a warranty at all, and shows no table', async () => {
    reportMock.mockResolvedValue(report([], 2));

    const { container } = render(<ClientWarrantyReport />);

    // On screen and in the print region, which prints the same sentence under the empty tables.
    expect(
      await screen.findAllByText('None of your devices has a warranty date on file yet.'),
    ).not.toHaveLength(0);
    expect(container.querySelector('#client-warranty-report-table')).toBeNull();
    expect(container.querySelector('[id^="client-warranty-report-bucket-"]')).toBeNull();
  });

  it('says the rows are capped while the group counts still cover the fleet', async () => {
    // One listed row, but the group count reports the whole fleet behind it.
    const capped = report([device()], 0, { truncated: true, total: 900 });
    capped.buckets = capped.buckets.map((bucket: any) =>
      bucket.bucket === 'd30' ? { ...bucket, count: 900 } : bucket,
    );
    reportMock.mockResolvedValue(capped);

    const { container } = render(<ClientWarrantyReport />);

    // On screen and again in the print region, so a printed copy carries it too.
    expect(
      await screen.findAllByText('Showing the 1 devices closest to expiry; the counts above cover every device.'),
    ).toHaveLength(2);
    expect(container.querySelector('#client-warranty-report-truncated')).toBeTruthy();
    expect(screen.getAllByText('900').length).toBeGreaterThan(0);
  });

  it('keeps the cap note off an uncapped report', async () => {
    reportMock.mockResolvedValue(report([device()]));

    const { container } = render(<ClientWarrantyReport />);
    await screen.findAllByText('Emerald Workstation');

    expect(container.querySelector('#client-warranty-report-truncated')).toBeNull();
  });

  it('exports what it shows, group label included and no financial column', () => {
    const csv = toCsv(buildWarrantyCsv(report([device()]), t, (day) => day.split('-').reverse().join('/')));

    const lines = csv.split('\n');
    expect(lines).toContain('Devices by time remaining');
    expect(lines).toContain('Within 30 days,1');
    expect(lines).toContain('Later,0');
    expect(lines).toContain('Time remaining,Device,Type,Serial / tag,Location,Warranty ends');
    // The expiry reads in the viewer's own date format, as it does on screen.
    expect(lines).toContain('Within 30 days,Emerald Workstation,Workstations,OZ-1234 / TAG-1,Throne Room,20/12/2026');
    expect(buildWarrantyCsv(report([device()]), t, (day) => day).filename).toBe('warranty-expiry-2026-12-04');
    for (const forbidden of ['purchase', 'cost', 'vendor', 'supplier', 'order_number', 'billing']) {
      expect(csv.toLowerCase()).not.toContain(forbidden);
    }
  });

  it('shows the server refusal rather than an empty report', async () => {
    reportMock.mockResolvedValue({ permissionError: 'Permission denied: The warranty report is not enabled for your account' });

    render(<ClientWarrantyReport />);

    expect(
      await screen.findByText('Permission denied: The warranty report is not enabled for your account'),
    ).toBeTruthy();
  });
});
