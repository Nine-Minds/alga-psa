// @vitest-environment jsdom

import React from 'react';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';

const getWarrantyAgingReport = vi.fn();

// The server-suite setup stubs this hook with empty automationIdProps, which
// strips DOM ids off UI Buttons — this test locates cards by #reports-view-*,
// so echo ids back (same pattern as Reports.projectHours.render.test.tsx).
vi.mock('@alga-psa/ui/ui-reflection/useAutomationIdAndRegister', () => ({
  useAutomationIdAndRegister: (params?: { id?: string }) => ({
    automationIdProps: params?.id
      ? { id: params.id, 'data-automation-id': params.id }
      : {},
    updateMetadata: vi.fn(),
  }),
}));

vi.mock('next/link', () => ({
  default: ({ children, ...rest }: any) => <a {...rest}>{children}</a>,
}));

const stubT = (_key: string, options?: Record<string, any>) => {
  const template = options?.defaultValue ?? _key;
  if (typeof template !== 'string' || !options) return template;
  return template.replace(/\{\{(\w+)\}\}/g, (match, token) =>
    options[token] === undefined ? match : String(options[token]),
  );
};
const stubTranslation = { t: stubT };
const stubFormatters = { formatCalendarDate: (day: string) => day };

vi.mock('@alga-psa/ui/lib/i18n/client', () => ({
  useTranslation: () => stubTranslation,
  useFormatters: () => stubFormatters,
}));

vi.mock('@alga-psa/ui/components/DateRangePicker', () => ({
  DateRangePicker: () => null,
  formatLocalYMD: (date: Date) => date.toISOString().slice(0, 10),
}));

vi.mock('@alga-psa/reporting/actions/assetReportActions', () => ({
  getWarrantyAgingReport: (...args: unknown[]) => getWarrantyAgingReport(...args),
}));

// The other reports stay pending so only the report under test renders content.
vi.mock('@alga-psa/reporting/actions/projectReportActions', () => ({
  getProjectHoursReport: vi.fn(() => new Promise(() => {})),
}));
vi.mock('@alga-psa/reporting/actions/helpdeskReportActions', () => ({
  getEmailChannelHealthReport: vi.fn(() => new Promise(() => {})),
  getEmployeeUtilizationReport: vi.fn(() => new Promise(() => {})),
  getTeamPerformanceReport: vi.fn(() => new Promise(() => {})),
  getTicketAgingReport: vi.fn(() => new Promise(() => {})),
  getTicketWorkloadReport: vi.fn(() => new Promise(() => {})),
  getTimeUtilizationReport: vi.fn(() => new Promise(() => {})),
}));

const { default: Reports } = await import('./Reports');

function deviceRow(overrides: Record<string, unknown> = {}) {
  return {
    assetId: 'a1',
    name: 'Emerald Workstation',
    assetType: 'workstation',
    serialNumber: 'OZ-1234',
    assetTag: 'TAG-1',
    status: 'active',
    clientId: 'c1',
    clientName: 'Emerald City',
    location: 'Throne Room',
    warrantyEndDate: '2026-12-20',
    daysRemaining: 16,
    bucket: 'd30',
    ...overrides,
  };
}

function reportWith(rows: any[], overrides: Record<string, unknown> = {}) {
  const counts: Record<string, number> = { expired: 0, d30: 0, d60: 0, d90: 0, y1: 0, m18: 0, later: 0 };
  for (const row of rows) counts[row.bucket] += 1;
  return {
    asOf: '2026-12-04',
    summary: {
      withWarranty: rows.length,
      expired: counts.expired,
      within90Days: counts.expired + counts.d30 + counts.d60 + counts.d90,
      clients: 1,
      ...(overrides.summary as Record<string, unknown> | undefined),
    },
    buckets: ['expired', 'd30', 'd60', 'd90', 'y1', 'm18', 'later'].map((bucket) => ({
      bucket,
      count: counts[bucket],
    })),
    rows,
    truncated: Boolean(overrides.truncated),
  };
}

async function openWarrantyAging() {
  const { container } = render(<Reports productCode="psa" tier="pro" />);
  const viewButton = container.querySelector('#reports-view-warranty-aging');
  expect(viewButton).toBeTruthy();
  await userEvent.click(viewButton as Element);
  return container;
}

afterEach(() => {
  cleanup();
  getWarrantyAgingReport.mockReset();
});

describe('Warranty Aging report rendering', () => {
  it('renders the device rows with their group and localized type', async () => {
    getWarrantyAgingReport.mockResolvedValue(reportWith([deviceRow()]));

    await openWarrantyAging();

    expect(await screen.findAllByText('Emerald Workstation')).not.toHaveLength(0);
    expect(screen.getAllByText('OZ-1234 / TAG-1').length).toBeGreaterThan(0);
    expect(screen.getAllByText('Within 30 days').length).toBeGreaterThan(0);
    // The registry slug never reaches the screen.
    expect(screen.queryByText('workstation')).toBeNull();
    expect(getWarrantyAgingReport).toHaveBeenCalledTimes(1);
  });

  it('counts every bucket of the shared scale, including the empty ones', async () => {
    getWarrantyAgingReport.mockResolvedValue(
      reportWith([deviceRow(), deviceRow({ assetId: 'a2', bucket: 'expired', daysRemaining: -3 })]),
    );

    const container = await openWarrantyAging();

    await waitFor(() => expect(container.querySelector('[data-bucket="later"]')).toBeTruthy());
    for (const bucket of ['expired', 'd30', 'd60', 'd90', 'y1', 'm18', 'later']) {
      expect(container.querySelector(`[data-bucket="${bucket}"]`)).toBeTruthy();
    }
    expect(screen.getAllByText('Expired').length).toBeGreaterThan(0);
  });

  it('says so when the table is capped, so a total is never read off the rows', async () => {
    getWarrantyAgingReport.mockResolvedValue(
      reportWith([deviceRow()], { truncated: true, summary: { withWarranty: 900, expired: 0, within90Days: 1, clients: 4 } }),
    );

    await openWarrantyAging();

    expect(
      await screen.findByText('Showing the 1 soonest to expire; the counts above cover every device.'),
    ).toBeTruthy();
    expect(screen.getAllByText('900').length).toBeGreaterThan(0);
  });

  it('renders the empty state when no device carries a warranty date', async () => {
    getWarrantyAgingReport.mockResolvedValue(reportWith([]));

    await openWarrantyAging();

    expect(await screen.findAllByText('No data for this report.')).not.toHaveLength(0);
  });

  it('shows the server refusal instead of an empty report', async () => {
    getWarrantyAgingReport.mockResolvedValue({
      permissionError: 'This report requires the Solo plan or higher.',
    });

    await openWarrantyAging();

    expect(await screen.findByText('This report requires the Solo plan or higher.')).toBeTruthy();
  });
});
