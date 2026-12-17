/**
 * @vitest-environment jsdom
 */

/**
 * The portal report renders exactly the sections the server echoed — and names
 * the ones it left out. The point of the test is the second half: a client must
 * never be shown a section heading with nothing under it, and must never see a
 * section the MSP switched off or their visibility scope excludes.
 */

import React from 'react';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const getClientPortalServiceSummary = vi.fn();
let formatterLocale = 'en';
/** Every key this screen asked for, so a key from the wrong namespace shows. */
const requestedKeys: string[] = [];

vi.mock('./ClientReportsShell', () => ({ ClientReportsShell: ({ children }: any) => <div>{children}</div> }));
vi.mock('@alga-psa/ui/lib/i18n/client', () => ({
  useFormatters: () => ({ formatNumber: (n: number, opts?: Intl.NumberFormatOptions) => new Intl.NumberFormat(formatterLocale, opts).format(n), formatCalendarDate: (day: string) => `localized(${day})` }),
  useTranslation: () => ({
    t: (key: string, options?: Record<string, any>) => {
      requestedKeys.push(key);
      const template = options?.defaultValue ?? key;
      if (typeof template !== 'string' || !options) return template;
      return template.replace(/\{\{(\w+)\}\}/g, (match, token) =>
        options[token] === undefined ? match : String(options[token]),
      );
    },
  }),
}));

vi.mock('@alga-psa/ui/components/DateRangePicker', () => ({
  DateRangePicker: ({ onChange }: { onChange: (range: unknown) => void }) => (
    <button
      type="button"
      onClick={() => onChange({ from: new Date('2026-11-30'), to: new Date('2026-09-01') })}
    >
      pick a backwards range
    </button>
  ),
  formatLocalYMD: (date: Date) => date.toISOString().slice(0, 10),
}));

vi.mock('@alga-psa/ui/components/PrintButton', () => ({
  PrintButton: () => <button type="button">Print</button>,
}));

vi.mock('../../actions/client-portal-actions/client-service-summary', () => ({
  getClientPortalServiceSummary: (...args: unknown[]) => getClientPortalServiceSummary(...args),
}));

const { ServiceSummaryReport } = await import('./ServiceSummaryReport');

function summary(overrides: Record<string, unknown> = {}) {
  return {
    rangeDays: 90,
    range: { from: '2026-09-01', to: '2026-11-30' },
    timeZone: 'America/New_York',
    clientId: 'client-a',
    clientName: 'Emerald City IT',
    period: { from: '2026-09-01', to: '2026-11-30' },
    includedSections: ['tickets', 'sla', 'hours', 'buckets', 'projects', 'csat'],
    omittedSections: [],
    tickets: {
      openedInPeriod: 42,
      closedInPeriod: 39,
      openAtPeriodEnd: 7,
      byStatus: [{ label: 'In progress', count: 5 }],
      rows: [],
    },
    sla: {
      responseMet: 40,
      responseMissed: 2,
      resolutionMet: 36,
      resolutionMissed: 3,
      responseRate: 95.2,
      resolutionRate: 92.3,
      avgResponseMinutes: 18,
      avgResolutionMinutes: 275,
      targetResponseMinutes: 30,
      targetResolutionMinutes: 480,
    },
    hours: {
      totalHours: 128.5,
      billableHours: 110,
      byService: [{ serviceId: 's1', serviceName: 'Remote support', hours: 90 }],
    },
    buckets: [
      {
        bucketKey: 'line-1:svc-1',
        label: 'Managed block',
        serviceName: 'Remote support',
        purchasedHours: 100,
        usedHours: 64,
        rolloverHours: 0,
        remainingHours: 36,
        periodStart: '2026-11-01',
        periodEnd: '2026-12-01',
      },
    ],
    projects: {
      open: 2,
      completedInPeriod: 1,
      rows: [
        {
          projectId: 'p1',
          projectNumber: 'PRJ-1',
          projectName: 'Yellow Brick Road',
          statusName: 'In progress',
          startDate: '2026-09-15',
          endDate: null,
          completedInPeriod: false,
          actualHours: null,
          budgetedHours: null,
          estimatedHours: null,
        },
      ],
    },
    csat: { periodAverage: 4.6, responseCount: 12, responseRate: 48, allTimeAverage: 4.4 },
    ...overrides,
  } as any;
}

beforeEach(() => {
  getClientPortalServiceSummary.mockReset();
  requestedKeys.length = 0;
});

afterEach(() => {
  cleanup();
});

describe('client portal ServiceSummaryReport', () => {
  it('asks for its own client with the default 90-day window', async () => {
    getClientPortalServiceSummary.mockResolvedValue(summary());

    render(<ServiceSummaryReport />);

    await waitFor(() => expect(getClientPortalServiceSummary).toHaveBeenCalledTimes(1));
    // No client id is ever sent: the action resolves the signed-in contact's client.
    expect(getClientPortalServiceSummary).toHaveBeenCalledWith(90);
  });

  it('shows a dash for rollover when the allowance period is unknown', async () => {
    const data = summary();
    getClientPortalServiceSummary.mockResolvedValue({
      ...data, buckets: [{ ...data.buckets[0], usedHours: null, remainingHours: null, rolloverHours: null }],
    });
    render(<ServiceSummaryReport />);
    expect(await screen.findByText(/Rolled over:? —/)).toBeTruthy();
  });

  it('distinguishes missing partial usage from zero and shows rollover', async () => {
    const data = summary();
    getClientPortalServiceSummary.mockResolvedValue({
      ...data, buckets: [{ ...data.buckets[0], usedHours: null, remainingHours: null, rolloverHours: 7 }],
    });
    render(<ServiceSummaryReport />);
    expect((await screen.findAllByText(/too little usage history/)).length).toBeGreaterThan(0);
    expect(screen.getByText(/—.*Rolled over.*7/)).toBeTruthy();
  });

  it('renders every included section', async () => {
    getClientPortalServiceSummary.mockResolvedValue(summary());

    render(<ServiceSummaryReport />);

    expect(await screen.findByText('Support requests')).toBeTruthy();
    expect(screen.getByText('Service levels')).toBeTruthy();
    expect(screen.getByText('Hours by service')).toBeTruthy();
    expect(screen.getByText('Prepaid hours')).toBeTruthy();
    expect(screen.getByText('Projects')).toBeTruthy();
    expect(screen.getAllByText('Projects completed in period').length).toBeGreaterThan(0);
    expect(screen.queryByText('Completed in period')).toBeNull();
    expect(screen.getByText('Your feedback')).toBeTruthy();
    expect(screen.getByText('localized(2026-09-01) to localized(2026-11-30)')).toBeTruthy();
    expect(screen.getByText('Remote support')).toBeTruthy();
    expect(screen.getByText('64 h used of 100 h — 36 h remaining · Rolled over: 0 h')).toBeTruthy();
    expect(screen.getByText('4.6 / 5')).toBeTruthy();
  });

  it('shows unavailable SLA rates separately from a measured zero', async () => {
    const data = summary();
    Object.assign(data.sla, { responseMet: 0, responseMissed: 0, responseRate: null, resolutionMet: 0, resolutionRate: 0 });
    getClientPortalServiceSummary.mockResolvedValue(data);
    render(<ServiceSummaryReport />);
    expect(await screen.findByText('0%')).toBeTruthy();
    expect(screen.getByText('Response on time').parentElement?.textContent).toContain('—');
  });

  it('hides omitted sections and names them instead', async () => {
    getClientPortalServiceSummary.mockResolvedValue(
      summary({
        includedSections: ['hours', 'buckets', 'projects'],
        omittedSections: [
          { section: 'tickets', reason: 'scope' },
          { section: 'sla', reason: 'setting' },
          { section: 'csat', reason: 'scope' },
        ],
        tickets: null,
        sla: null,
        csat: null,
      }),
    );

    const { container } = render(<ServiceSummaryReport />);

    await waitFor(() => expect(container.querySelector('#client-portal-report-omitted')).toBeTruthy());
    expect(screen.queryByText('Support requests')).toBeNull();
    expect(screen.queryByText('Service levels')).toBeNull();
    expect(screen.queryByText('Your feedback')).toBeNull();
    const notes = container.querySelector('#client-portal-report-omitted')!.textContent ?? '';
    expect(notes).toContain('tickets is not included in this report.');
    expect(notes).toContain('sla is not included in this report.');
    expect(notes).toContain('csat is not included in this report.');
    // What is left still renders.
    expect(screen.getByText('Hours by service')).toBeTruthy();
  });

  it('shows the refusal message when the report is not available', async () => {
    getClientPortalServiceSummary.mockResolvedValue({
      permissionError: 'This report is not available in your portal',
      messageKey: 'client-portal:errors.access.reportDisabled',
    });

    render(<ServiceSummaryReport />);

    expect(await screen.findByText('This report is not available in your portal')).toBeTruthy();
    expect(screen.queryByText('Support requests')).toBeNull();
  });

  it('names time logged without a service instead of leaving a blank line', async () => {
    getClientPortalServiceSummary.mockResolvedValue(
      summary({
        hours: {
          totalHours: 10,
          billableHours: 8,
          byService: [
            { serviceId: 's1', serviceName: 'Remote support', hours: 8 },
            { serviceId: '', serviceName: '', hours: 2 },
          ],
        },
      }),
    );

    render(<ServiceSummaryReport />);

    expect(await screen.findByText('Remote support')).toBeTruthy();
    expect(screen.getByText('Other work')).toBeTruthy();
  });

  it('reads the custom-range complaint from the portal namespace', async () => {
    getClientPortalServiceSummary.mockResolvedValue(summary());

    const { container } = render(<ServiceSummaryReport />);
    await screen.findByText('Support requests');
    screen.getByRole('button', { name: 'pick a backwards range' }).click();

    await waitFor(() => expect(container.querySelector('#client-portal-report-range-error')).toBeTruthy());
    // The problem catalogue's own keys live in msp/reports, a namespace this
    // screen never loads: asking for them left the message English everywhere.
    expect(requestedKeys).toContain('reports.range.errors.backwards');
    expect(requestedKeys.some((key) => key.startsWith('errors.report.range.'))).toBe(false);
  });

  it('lists two prepaid pools that share a name', async () => {
    // Two contract lines may each call their pool "Managed block", so the
    // label is not an identity; keying rows by it dropped one of the two.
    getClientPortalServiceSummary.mockResolvedValue(
      summary({
        buckets: [
          {
            bucketKey: 'line-1:svc-1',
            label: 'Managed block',
            serviceName: 'Remote support',
            purchasedHours: 100,
            usedHours: 64,
            rolloverHours: 0,
            remainingHours: 36,
            periodStart: '2026-11-01',
            periodEnd: '2026-12-01',
          },
          {
            bucketKey: 'line-2:svc-2',
            label: 'Managed block',
            serviceName: 'Onsite support',
            purchasedHours: 20,
            usedHours: 5,
            rolloverHours: 0,
            remainingHours: 15,
            periodStart: '2026-10-01',
            periodEnd: '2026-10-31',
          },
        ],
      }),
    );

    render(<ServiceSummaryReport />);

    await screen.findByText('Prepaid hours');
    expect(screen.getAllByText('Managed block')).toHaveLength(2);
    expect(screen.getByText('localized(2026-10-01) – localized(2026-10-31)')).toBeTruthy();
    expect(screen.getByText('localized(2026-11-01) – localized(2026-12-01)')).toBeTruthy();
  });

  it('never renders hours-vs-estimate or ticket detail for a client', async () => {
    getClientPortalServiceSummary.mockResolvedValue(summary());

    render(<ServiceSummaryReport />);

    await screen.findByText('Projects');
    // Portal project rows carry only the fields the projects list already shows.
    expect(screen.queryByText(/budget/i)).toBeNull();
    expect(screen.queryByText(/estimate/i)).toBeNull();
  });
});

 it('localizes missing statuses and project dates in the printable region', async () => {
   const data = summary();
   data.tickets.byStatus = [{ label: '', count: 2 }];
   data.projects.rows[0].statusName = '';
   getClientPortalServiceSummary.mockResolvedValue(data);
   const { container } = render(<ServiceSummaryReport />);
   await waitFor(() => expect(screen.getAllByText(/No status/)).toHaveLength(2));
   const print = container.querySelector('.app-print-root');
   expect(print?.textContent).toContain('localized(2026-09-15)');
   expect(print?.textContent).toContain('localized(2026-09-01) to localized(2026-11-30)');
   expect(print?.textContent).not.toContain('Unknown');
 });

 it('honors the inclusion echo even if an excluded section has a payload', async () => {
   getClientPortalServiceSummary.mockResolvedValue(summary({ includedSections: ['projects'] }));
   render(<ServiceSummaryReport />);
   await waitFor(() => expect(screen.getByText(/Yellow Brick Road/)).toBeTruthy());
   expect(screen.queryByText('Support requests')).toBeNull();
   expect(screen.queryByText('Your feedback')).toBeNull();
   expect(screen.queryByText('Remote support')).toBeNull();
 });

it('labels period prepaid usage and formats ratings using the application locale', async () => {
  formatterLocale = 'de';
  try {
    getClientPortalServiceSummary.mockResolvedValue(summary({ timeZone: 'America/New_York' }));
    const { container } = render(<ServiceSummaryReport />);
    await screen.findByText('4,6 / 5');
    expect(container.querySelector('.app-print-root')?.textContent).toContain('Usage is for the selected period.');
    expect(screen.getByText('128,5 h')).toBeTruthy();
  } finally { formatterLocale = 'en'; }
});
