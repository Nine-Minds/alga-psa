// @vitest-environment jsdom

import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const getSlaOverview = vi.fn();
const getSlaTrend = vi.fn();
const getBreachRateByPriority = vi.fn();
const getRecentBreaches = vi.fn();
const getTicketsAtRisk = vi.fn();

vi.mock('../../actions/slaReportingActions', () => ({
  getSlaOverview: (...args: unknown[]) => getSlaOverview(...args),
  getSlaTrend: (...args: unknown[]) => getSlaTrend(...args),
  getBreachRateByPriority: (...args: unknown[]) => getBreachRateByPriority(...args),
  getRecentBreaches: (...args: unknown[]) => getRecentBreaches(...args),
  getTicketsAtRisk: (...args: unknown[]) => getTicketsAtRisk(...args),
}));

const stubT = (key: string, options?: Record<string, unknown>) => {
  const template = (options?.defaultValue as string) ?? key;
  if (typeof template !== 'string' || !options) return template;
  return template.replace(/\{\{(\w+)\}\}/g, (match, token) =>
    options[token] === undefined ? match : String(options[token]),
  );
};

vi.mock('@alga-psa/ui/lib/i18n/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/ui/lib/i18n/client')>()),
  useTranslation: () => ({ t: stubT }),
  useFormatters: () => ({
    formatCalendarDate: (day: string) => day,
    formatDate: (day: string) => String(day),
    formatNumber: (value: number) => String(value),
    formatCurrency: (value: number) => String(value),
  }),
}));

const { formatLocalYMD } = await import('@alga-psa/ui/components/DateRangePicker');
const { SlaDashboardView } = await import('./SlaDashboardView');

const overview = {
  compliance: {
    overallRate: 92,
    responseRate: 95,
    resolutionRate: 90,
    totalTickets: 40,
    responseMetCount: 38,
    responseBreachedCount: 2,
    resolutionMetCount: 36,
    resolutionBreachedCount: 4,
  },
  atRiskCount: 3,
  pausedCount: 1,
};

beforeEach(() => {
  getSlaOverview.mockResolvedValue(overview);
  getSlaTrend.mockResolvedValue([]);
  getBreachRateByPriority.mockResolvedValue([]);
  getRecentBreaches.mockResolvedValue([]);
  getTicketsAtRisk.mockResolvedValue([]);
});

afterEach(() => {
  vi.clearAllMocks();
  cleanup();
});

/**
 * Hosted in the reports hub, the SLA dashboard reports on the hub's window.
 *
 * The complaint that drove this: the hub's header had no range control for SLA, because the dashboard
 * kept a selector of its own buried in the pane. Now there is one control, in the header, in the URL —
 * and the figures have to actually follow it.
 */
describe('SlaDashboardView hosted in the reports hub', () => {
  it('filters by the window it was handed and hides its own selector', async () => {
    render(<SlaDashboardView hostedRange={{ from: '2026-01-01', to: '2026-01-31', timeZone: 'America/New_York' }} />);

    await waitFor(() => {
      expect(getSlaOverview).toHaveBeenCalled();
    });

    const filters = { dateFrom: '2026-01-01', dateTo: '2026-01-31', timeZone: 'America/New_York' };
    expect(getSlaOverview).toHaveBeenCalledWith(filters, expect.any(String));
    expect(getTicketsAtRisk).toHaveBeenCalledWith(10, filters, getSlaOverview.mock.calls[0][1]);
    // 31 inclusive days, so the trend is asked for the same span the header names.
    expect(getSlaTrend).toHaveBeenCalledWith({ dateFrom: '2026-01-01', dateTo: '2026-01-31', timeZone: 'America/New_York' }, 31);
    // No second range control inside the pane to disagree with the header's.
    expect(document.querySelector('#sla-dashboard-range')).toBeNull();
  });

  it('keeps its own selector when it is the settings tab rather than a hosted pane', async () => {
    render(<SlaDashboardView />);

    await waitFor(() => {
      expect(getSlaOverview).toHaveBeenCalled();
    });

    // Standalone it owns the window, so the select is there.
    expect(document.querySelector('#sla-dashboard-range')).toBeTruthy();

    // ...and "Last 30 days" is the same 30 days the hub would ask for: counting a whole 30 days back
    // from now covered 31, so the settings tab and the hub reported different compliance under one label.
    const { dateFrom, dateTo } = getSlaOverview.mock.calls[0][0];
    const today = new Date();
    const expectedTo = formatLocalYMD(today);
    const expectedFrom = formatLocalYMD(
      new Date(today.getFullYear(), today.getMonth(), today.getDate() - 29),
    );
    expect({ dateFrom, dateTo }).toEqual({ dateFrom: expectedFrom, dateTo: expectedTo });
    expect(getSlaTrend.mock.calls[0][1]).toBe(30);
  });

  it('carries a print region, so the hub\'s Print button is not a blank sheet', async () => {
    render(<SlaDashboardView hostedRange={{ from: '2026-01-01', to: '2026-01-31' }} />);

    await waitFor(() => {
      expect(document.querySelector('#sla-dashboard-print-region')).toBeTruthy();
    });

    // The print stylesheet hides everything outside a print region, so without one the hub's Print
    // button printed an all-hidden document. The region carries the figures, not just a heading.
    const region = document.querySelector('#sla-dashboard-print-region') as HTMLElement;
    expect(region.className).toContain('app-print-root');
    expect(region.textContent).toContain('SLA attainment');
    // The window named through the date formatter, not as a raw ISO pair.
    expect(region.textContent).toContain('2026-01-01 to 2026-01-31');
    expect(region.textContent).toContain('92');
  });

  it('says why rather than showing an empty dashboard when the report is refused', async () => {
    // The shape the reporting actions return a refusal in — returned, not thrown, so it survives the
    // server-action boundary.
    getSlaOverview.mockResolvedValue({ permissionError: 'Report not available for your role.' });

    render(<SlaDashboardView hostedRange={{ from: '2026-01-01', to: '2026-01-31' }} />);

    await waitFor(() => {
      expect(screen.getByText('Report not available for your role.')).toBeTruthy();
    });
  });

  it('shows the ticket-access refusal as a plain message, not an error state', async () => {
    const refusal = 'Permission denied: Ticket reports are unavailable when your access policy hides ticket fields.';
    getSlaOverview.mockResolvedValue({ permissionError: refusal });

    render(<SlaDashboardView hostedRange={{ from: '2026-01-01', to: '2026-01-31' }} />);

    const message = await screen.findByText(refusal);
    expect(message.id).toBe('sla-dashboard-no-access');
    expect(message.className).not.toContain('destructive');
  });
});

it('keeps links to tracked, at-risk and paused populations when all three counts are zero', async () => {
  const links = {
    tracked: '/msp/tickets?reportWhere=measured',
    responseMeasured: '/msp/tickets?reportWhere=response-measured',
    responseMet: '/msp/tickets?reportWhere=met',
    responseBreached: '/msp/tickets?reportWhere=breached',
    atRisk: '/msp/tickets?reportWhere=risk',
    paused: '/msp/tickets?reportWhere=paused',
  };
  getSlaOverview.mockResolvedValue({
    ...overview,
    links,
    compliance: { ...overview.compliance, totalTickets: 0, responseMetCount: 0, responseBreachedCount: 0 },
    atRiskCount: 0,
    pausedCount: 0,
  });
  render(<SlaDashboardView hostedRange={{ from: '2026-01-01', to: '2026-01-31' }} />);
  await waitFor(() => {
    const destinations = screen.getAllByRole('link').map(link => link.getAttribute('href'));
    for (const destination of Object.values(links)) expect(destinations).toContain(destination);
    for (const [rate, href] of [[overview.compliance.overallRate, links.tracked], [overview.compliance.responseRate, links.responseMeasured]]) {
      expect(screen.getAllByRole('link', { name: `${rate}%` }).map(link => link.getAttribute('href'))).toEqual([href, href]);
    }
  });
});

it('links chart rates and counts to their distinct server-provided populations', async () => {
  const measured = (key: string) => `/msp/tickets?reportWhere=${key}-measured`;
  const breached = (key: string) => `/msp/tickets?reportWhere=${key}-breached`;
  getBreachRateByPriority.mockResolvedValue([
    { dimensionId: 'high', dimensionName: 'High', breachRate: 50, totalTickets: 2, breachedCount: 1,
      ticketsHref: measured('high'), breachesHref: breached('high') },
    { dimensionId: 'low', dimensionName: 'Low', breachRate: 0, totalTickets: 1, breachedCount: 0,
      ticketsHref: measured('low'), breachesHref: breached('low') },
  ]);
  getSlaTrend.mockResolvedValue([
    { date: '2026-01-01', complianceRate: 50, ticketCount: 2, breachCount: 1,
      ticketsHref: measured('day-one'), breachesHref: breached('day-one') },
    { date: '2026-01-02', complianceRate: 100, ticketCount: 1, breachCount: 0,
      ticketsHref: measured('day-two'), breachesHref: breached('day-two') },
  ]);
  render(<SlaDashboardView hostedRange={{ from: '2026-01-01', to: '2026-01-02', timeZone: 'America/New_York' }} />);

  const high = await screen.findByRole('link', { name: 'High Breach rate 50%' });
  expect(high.tagName).toBe('A');
  expect(high.tabIndex).toBe(0);
  const low = screen.getByRole('link', { name: 'Low Breach rate 0%' });

  fireEvent.click(screen.getByText('Tickets by day'));
  const dayOne = screen.getByRole('link', { name: '2026-01-01 Compliance 50%' });
  const dayTwo = screen.getByRole('link', { name: '2026-01-02 Compliance 100%' });
  for (const [link, key, countName, breachName] of [
    [high, 'high', '2 measured', '1 breached'],
    [low, 'low', '1 measured', '0 breached'],
    [dayOne, 'day-one', '2 tickets', '1 breached'],
    [dayTwo, 'day-two', '1 tickets', '0 breached'],
  ] as const) {
    expect(link.getAttribute('href')).toBe(measured(key));
    const row = within(link.closest('li')!);
    expect(row.getByRole('link', { name: countName }).getAttribute('href')).toBe(measured(key));
    expect(row.getByRole('link', { name: breachName }).getAttribute('href')).toBe(breached(key));
  }
});
