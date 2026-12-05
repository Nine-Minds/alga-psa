/**
 * @vitest-environment jsdom
 */
import React from 'react';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const reportMock = vi.hoisted(() => vi.fn());
const downloads = vi.hoisted(() => [] as Array<{ name: string; body: string }>);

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
vi.mock('@alga-psa/ui/components/PrintButton', () => ({
  PrintButton: (props: { id?: string }) => <button type="button" id={props.id}>print</button>,
}));
// The CSV helper writes through an anchor click; capture what it would hand the
// browser instead (the blob body is what the test is actually about).
vi.mock('./reportCsv', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./reportCsv')>();
  return {
    ...actual,
    downloadCsv: (name: string, header: string[], rows: string[][]) => {
      downloads.push({ name, body: [header.map(actual.csvCell).join(','), ...rows.map((row) => row.join(','))].join('\r\n') });
    },
  };
});

import { ClientWarrantyReport } from './ClientWarrantyReport';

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
  };
}

describe('ClientWarrantyReport', () => {
  beforeEach(() => {
    reportMock.mockReset();
    downloads.length = 0;
  });
  afterEach(cleanup);

  it('renders a device under its time-remaining group, with a localized type', async () => {
    reportMock.mockResolvedValue(report([device()]));

    const { container } = render(<ClientWarrantyReport />);

    expect(await screen.findAllByText('Emerald Workstation')).not.toHaveLength(0);
    expect(container.querySelector('#client-warranty-report-bucket-d30')).toBeTruthy();
    expect(screen.getAllByText('Within 30 days').length).toBeGreaterThan(0);
    expect(screen.getAllByText('OZ-1234 / TAG-1').length).toBeGreaterThan(0);
    // The registry slug never reaches the screen.
    expect(screen.queryByText('workstation')).toBeNull();
  });

  it('leads with the expired group and counts it in the tiles', async () => {
    reportMock.mockResolvedValue(
      report([device({ bucket: 'expired', asset_id: 'a0', name: 'Rusted Server', days_remaining: -12 }), device()], 3),
    );

    const { container } = render(<ClientWarrantyReport />);

    await waitFor(() => expect(container.querySelector('#client-warranty-report-bucket-expired')).toBeTruthy());
    const groups = Array.from(container.querySelectorAll('[id^="client-warranty-report-bucket-"]'))
      .map((node) => node.id);
    expect(groups).toEqual([
      'client-warranty-report-bucket-expired',
      'client-warranty-report-bucket-d30',
    ]);
    expect(screen.getAllByText('No warranty date on file').length).toBeGreaterThan(0);
    expect(screen.getAllByText('3').length).toBeGreaterThan(0);
  });

  it('hides a group with nothing in it, and says so when nothing has a warranty at all', async () => {
    reportMock.mockResolvedValue(report([], 2));

    const { container } = render(<ClientWarrantyReport />);

    expect(
      await screen.findByText('None of your devices has a warranty date on file yet.'),
    ).toBeTruthy();
    expect(container.querySelector('[id^="client-warranty-report-bucket-"]')).toBeNull();
  });

  it('says the rows are capped while the group counts still cover the fleet', async () => {
    // One listed row, but the group count reports the whole fleet behind it.
    const capped = report([device()], 0, { truncated: true, total: 900 });
    capped.buckets = capped.buckets.map((bucket) =>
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

  it('exports what it shows, group label included and no financial column', async () => {
    reportMock.mockResolvedValue(report([device()]));

    const { container } = render(<ClientWarrantyReport />);
    await screen.findAllByText('Emerald Workstation');

    await userEvent.click(container.querySelector('#client-warranty-report-export-button') as Element);

    expect(downloads).toHaveLength(1);
    expect(downloads[0].name).toBe('warranty-expiry-2026-12-04.csv');
    const [header, row] = downloads[0].body.split('\r\n');
    expect(header).toBe('"Time remaining","Device","Type","Serial / tag","Location","Warranty ends"');
    expect(row).toBe('"Within 30 days","Emerald Workstation","Workstations","OZ-1234 / TAG-1","Throne Room","2026-12-20"');
    for (const forbidden of ['purchase', 'cost', 'vendor', 'supplier', 'order_number', 'billing']) {
      expect(downloads[0].body.toLowerCase()).not.toContain(forbidden);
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
