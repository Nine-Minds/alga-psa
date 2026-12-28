// @vitest-environment jsdom

/**
 * What the MSP summary actually puts on screen: the sections the server
 * returned, and a named reason for each one it left out.
 */

import React from 'react';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

const getClientServiceSummaryReport = vi.fn();
let formatterLocale = 'en';

vi.mock('@alga-psa/ui/ui-reflection/useAutomationIdAndRegister', () => ({
  useAutomationIdAndRegister: (params?: { id?: string }) => ({
    automationIdProps: params?.id ? { id: params.id, 'data-automation-id': params.id } : {},
    updateMetadata: vi.fn(),
  }),
}));

const stubT = (key: string, options?: Record<string, any>) => {
  const template = options?.defaultValue ?? key;
  if (typeof template !== 'string' || !options) return template;
  return template.replace(/\{\{(\w+)\}\}/g, (match, token) =>
    options[token] === undefined ? match : String(options[token]),
  );
};
const stubTranslation = { t: stubT };

vi.mock('@alga-psa/ui/lib/i18n/client', () => ({
  useTranslation: () => stubTranslation,
  useFormatters: () => ({ formatNumber: (n: number, opts?: Intl.NumberFormatOptions) => new Intl.NumberFormat(formatterLocale, opts).format(n), formatCalendarDate: (day: string) => day }),
}));

vi.mock('@alga-psa/ui/components/DateRangePicker', () => ({
  DateRangePicker: () => null,
  formatLocalYMD: (date: Date) => date.toISOString().slice(0, 10),
}));

vi.mock('@alga-psa/ui/components/ClientPicker', () => ({
  ClientPicker: () => <div data-testid="client-picker" />,
}));

vi.mock('@alga-psa/clients/actions/clientPickerActions', () => ({
  searchClientsForPicker: vi.fn(async () => ({ clients: [], total: 0 })),
}));

vi.mock('@alga-psa/reporting/actions/clientServiceSummaryActions', () => ({
  getClientServiceSummaryReport: (...args: unknown[]) => getClientServiceSummaryReport(...args),
}));

const { default: ClientServiceSummaryReport } = await import('./ClientServiceSummaryReport');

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
      rows: [
        {
          ticketId: 't1',
          ticketNumber: 'TK-1001',
          title: 'Scarecrow cannot print',
          priority: 'High',
          status: 'Closed',
          openedAt: '2026-10-01T09:00:00.000Z',
          closedAt: '2026-10-01T15:00:00.000Z',
        },
      ],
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
          actualHours: 22,
          budgetedHours: 40,
          estimatedHours: 30,
        },
      ],
    },
    csat: { periodAverage: 4.6, responseCount: 12, responseRate: 48, allTimeAverage: 4.4 },
    ...overrides,
  } as any;
}

afterEach(() => {
  cleanup();
  getClientServiceSummaryReport.mockReset();
});

describe('Client Service Summary (MSP) rendering', () => {
  it('asks for nothing until a client is picked', async () => {
    render(<ClientServiceSummaryReport range={90} />);

    expect(screen.getByTestId('client-picker')).toBeTruthy();
    expect(screen.getByText('Choose a client to build their service summary.')).toBeTruthy();
    expect(getClientServiceSummaryReport).not.toHaveBeenCalled();
  });

  it('shows a dash for rollover when the allowance period is unknown', async () => {
    const data = summary();
    getClientServiceSummaryReport.mockResolvedValue({
      ...data, buckets: [{ ...data.buckets[0], usedHours: null, remainingHours: null, rolloverHours: null }],
    });
    render(<ClientServiceSummaryReport range={90} clientId="client-a" />);
    expect(await screen.findByText(/Rolled over:? —/)).toBeTruthy();
  });

  it('distinguishes missing partial usage from zero and shows rollover', async () => {
    const data = summary();
    getClientServiceSummaryReport.mockResolvedValue({
      ...data, buckets: [{ ...data.buckets[0], usedHours: null, remainingHours: null, rolloverHours: 7 }],
    });
    render(<ClientServiceSummaryReport range={90} clientId="client-a" />);
    expect((await screen.findAllByText(/too little usage history/)).length).toBeGreaterThan(0);
    expect(screen.getByText(/—.*Rolled over.*7/)).toBeTruthy();
  });

  it('links actual and target timing values to their separate ticket samples', async () => {
    const data = summary();
    const hrefs = {
      avgResponse: '/msp/tickets?reportWhere=actual-response',
      avgResolution: '/msp/tickets?reportWhere=actual-resolution',
      targetResponse: '/msp/tickets?reportWhere=target-response',
      targetResolution: '/msp/tickets?reportWhere=target-resolution',
    };
    getClientServiceSummaryReport.mockResolvedValue({ ...data, sla: { ...data.sla, links: hrefs } });
    render(<ClientServiceSummaryReport range={90} clientId="client-a" />);
    expect((await screen.findByRole('link', { name: '18m' })).getAttribute('href')).toBe(hrefs.avgResponse);
    expect(screen.getByRole('link', { name: '4h 35m' }).getAttribute('href')).toBe(hrefs.avgResolution);
    expect(screen.getByRole('link', { name: '30m' }).getAttribute('href')).toBe(hrefs.targetResponse);
    expect(screen.getByRole('link', { name: '8h' }).getAttribute('href')).toBe(hrefs.targetResolution);
  });

  it('renders every section for a fixed client', async () => {
    getClientServiceSummaryReport.mockResolvedValue(summary());

    render(<ClientServiceSummaryReport range={90} clientId="client-a" />);

    expect(await screen.findAllByText('42')).not.toHaveLength(0);
    expect(screen.getAllByText('Remote support').length).toBeGreaterThan(0);
    expect(screen.getAllByText('Managed block').length).toBeGreaterThan(0);
    expect(screen.getAllByText('Yellow Brick Road').length).toBeGreaterThan(0);
    expect(screen.getAllByText('4.6 / 5').length).toBeGreaterThan(0);
    // The ticket detail table only exists in the print variant.
    expect(screen.getAllByText('Projects completed in period').length).toBeGreaterThan(0);
    expect(screen.getByText('Completed in period')).toBeTruthy();
    expect(screen.getAllByText('Scarecrow cannot print').length).toBeGreaterThan(0);
    expect(getClientServiceSummaryReport).toHaveBeenCalledWith('client-a', 90);
    // No picker when the client is fixed.
    expect(screen.queryByTestId('client-picker')).toBeNull();
  });

  it('names time logged without a service on screen and in print', async () => {
    getClientServiceSummaryReport.mockResolvedValue(
      summary({
        hours: {
          totalHours: 128.5,
          billableHours: 110,
          byService: [
            { serviceId: 's1', serviceName: 'Remote support', hours: 90 },
            { serviceId: '', serviceName: '', hours: 38.5 },
          ],
        },
      }),
    );

    render(<ClientServiceSummaryReport range={90} clientId="client-a" />);

    // Once in the on-screen list, once in the printable table.
    await waitFor(() => expect(screen.getAllByText('Other work').length).toBeGreaterThan(1));
  });

  it('names an omitted section instead of rendering it empty', async () => {
    getClientServiceSummaryReport.mockResolvedValue(
      summary({
        includedSections: ['tickets', 'projects'],
        omittedSections: [
          { section: 'hours', reason: 'permission' },
          { section: 'buckets', reason: 'permission' },
          { section: 'sla', reason: 'setting' },
          { section: 'csat', reason: 'scope' },
        ],
        hours: null,
        buckets: null,
        sla: null,
        csat: null,
      }),
    );

    const { container } = render(<ClientServiceSummaryReport range={90} clientId="client-a" />);

    await waitFor(() => expect(container.querySelector('#client-service-summary-omitted')).toBeTruthy());
    const notes = container.querySelector('#client-service-summary-omitted')!.textContent ?? '';
    expect(notes).toContain('Work delivered is not shown: your role does not include this data.');
    expect(notes).toContain('Prepaid hours is not shown: your role does not include this data.');
    expect(notes).toContain('Service levels is not shown: it is switched off for this report.');
    expect(notes).toContain('Satisfaction is not shown: you only see part of this client’s records.');
    // Nothing from the omitted sections leaks onto the page.
    expect(screen.queryByText('Managed block')).toBeNull();
  });

  it('shows the action error rather than a blank report', async () => {
    getClientServiceSummaryReport.mockResolvedValue({
      permissionError: 'You do not have access to this client.',
    });

    render(<ClientServiceSummaryReport range={90} clientId="client-b" />);

    expect(await screen.findByText('You do not have access to this client.')).toBeTruthy();
  });
});

it('labels period prepaid usage in both screen and print and uses the app locale', async () => {
  formatterLocale = 'de';
  try {
    const data = summary({ timeZone: 'America/New_York' });
    data.csat.responseRate = 66.67;
    data.sla.responseRate = null;
    data.sla.responseMet = data.sla.responseMissed = 0;
    getClientServiceSummaryReport.mockResolvedValue(data);
    const { container } = render(<ClientServiceSummaryReport range={90} clientId="client-a" />);
    await screen.findAllByText('4,6 / 5');
    expect(screen.getAllByText(/128,5 hrs/).length).toBeGreaterThan(0);
    expect(screen.getAllByText(/Usage is for the selected period/).length).toBeGreaterThan(1);
    const print = container.querySelector('.app-print-root')?.textContent;
    expect(print).toContain('remaining hours are calculated at period end');
    expect(print).toContain('66,67');
    expect(print).not.toContain('0/0');
    expect(print).toContain('2026-11-01 – 2026-12-01');
    expect(screen.getAllByText('2026-11-01 – 2026-12-01')).toHaveLength(2);
  } finally { formatterLocale = 'en'; }
});


it('prints ticket timestamps in the report timezone while preserving date-only deadlines', async () => {
  const data = summary();
  data.tickets!.rows[0].openedAt = '2026-12-02T04:30:00Z';
  data.tickets!.rows[0].closedAt = '2026-12-02T04:45:00Z';
  data.projects!.rows[0].endDate = '2026-12-02';
  getClientServiceSummaryReport.mockResolvedValue(data);
  const { container } = render(<ClientServiceSummaryReport range={90} clientId="client-a" />);
  await screen.findAllByText('Scarecrow cannot print');
  const print = container.querySelector('.app-print-root')!;
  const ticket = Array.from(print.querySelectorAll('tr')).find((row) => row.textContent?.includes('TK-1001'))!;
  expect(ticket.textContent).toContain('2026-12-012026-12-01');
  expect(print.textContent).toContain('2026-12-02');
});
