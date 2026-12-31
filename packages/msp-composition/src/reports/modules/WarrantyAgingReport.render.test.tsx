// @vitest-environment jsdom

import React from 'react';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';

const getWarrantyAgingReport = vi.fn();

// The server-suite setup stubs this hook with empty automationIdProps, which
// strips DOM ids off UI Buttons — this test locates the hub's controls by id,
// so echo ids back (same pattern as ProjectHoursReport.render.test.tsx).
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
// Deliberately NOT the identity: this stands in for a viewer whose date-format
// preference is DD/MM/YYYY, so a raw `YYYY-MM-DD` day reaching the screen, the
// subtitle or the CSV is visible to the assertions below rather than silently
// passing the way an identity formatter lets it.
const stubFormatters = {
  formatCalendarDate: (day: string) => {
    const [year, month, dayOfMonth] = String(day).split('-');
    return dayOfMonth ? `${dayOfMonth}/${month}/${year}` : String(day);
  },
};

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

vi.mock('@alga-psa/reporting/actions/reportScheduleActions', () => ({
  getReportScheduleCapabilities: vi.fn(async () => ({ canRead: false, canCreate: false })),
}));

// The hub reads the window out of the URL and writes it back; neither matters to this report,
// whose window is fixed at "today".
vi.mock('next/navigation', () => ({
  useRouter: () => ({ replace: vi.fn(), push: vi.fn(), prefetch: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
}));

// The catalog entry the hub mounts this module from: warranty cover is measured from today, so the
// entry declares no range mode and the hub shows no window controls over it.
const entry = {
  id: 'warranty-aging',
  titleKey: 'reportsPage.reportCatalog.warrantyAging.title',
  titleDefault: 'Warranty Aging',
  descriptionKey: 'reportsPage.reportCatalog.warrantyAging.description',
  descriptionDefault: 'Managed devices grouped by the warranty cover they have left.',
  category: 'assets',
  icon: 'shield-check',
  products: ['psa'],
  minimumTier: 'pro',
  requiredPermissions: [
    { resource: 'reports', action: 'read' },
    { resource: 'asset', action: 'read' },
  ],
  rangeMode: 'none',
  fixedWindowKey: 'reportsPage.dateRange.warrantyAsOfToday',
  fixedWindowDefault: 'Every managed device with a warranty date, measured from today',
  clientScope: 'narrowed',
  employeeScope: 'none',
} as any;

const { default: ReportsHub } = await import('../ReportsHub');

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
  const { container } = render(
    <ReportsHub
      reports={[entry]}
      selectedReportId="warranty-aging"
      initialRangeDays={30}
      initialRange={null}
      initialMonth={null}
    />,
  );
  await waitFor(() => expect(getWarrantyAgingReport).toHaveBeenCalled());
  return container;
}

afterEach(() => {
  cleanup();
  getWarrantyAgingReport.mockReset();
  // Restores the URL object-URL spies the CSV test installs.
  vi.restoreAllMocks();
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

  it("reads warranty dates in the viewer's own date format, on screen and in the CSV", async () => {
    getWarrantyAgingReport.mockResolvedValue(reportWith([deviceRow()]));
    const blobs: Blob[] = [];
    const createObjectURL = vi
      .spyOn(URL, 'createObjectURL')
      .mockImplementation((blob: Blob | MediaSource) => {
        blobs.push(blob as Blob);
        return 'blob:warranty-aging';
      });
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
    // The download anchor's click would make jsdom attempt a navigation; the
    // blob is already captured by then, so a no-op keeps the log clean.
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});

    const container = await openWarrantyAging();

    // The expiry cell and the "as of" line both go through the formatter.
    expect(await screen.findAllByText('20/12/2026')).not.toHaveLength(0);
    expect(screen.queryByText('2026-12-20')).toBeNull();
    expect(
      screen.getAllByText('Warranty cover remaining as of 04/12/2026').length,
    ).toBeGreaterThan(0);
    expect(screen.queryByText('Warranty cover remaining as of 2026-12-04')).toBeNull();

    // The hub's own Export CSV button, which the module hands a builder to: clicking it proves the
    // registration reached the hub, not just that the builder exists.
    await userEvent.click(container.querySelector('#reports-export-csv') as Element);

    expect(createObjectURL).toHaveBeenCalled();
    // jsdom's Blob has no text(); FileReader is how it reads one back.
    const csv = await new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result));
      reader.onerror = () => reject(reader.error);
      reader.readAsText(blobs[0]);
    });
    expect(csv).toContain('20/12/2026');
    expect(csv).not.toContain('2026-12-20');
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
