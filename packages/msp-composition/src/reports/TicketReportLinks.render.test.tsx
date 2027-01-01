// @vitest-environment jsdom
import React from 'react';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { MetricCard } from './reportPrimitives';
import { BucketList } from './modules/reportShared';

import EmailChannelHealthView, { buildCsv as buildEmailCsv } from './modules/EmailChannelHealthReport';
import TimeUtilizationView from './modules/TimeUtilizationReport';
import { toCsv } from '@alga-psa/ui/lib/csv';
import TeamPerformanceView from './modules/TeamPerformanceReport';
import TicketWorkloadView from './modules/TicketWorkloadReport';
import TicketAgingView from './modules/TicketAgingReport';
import SlaBreachRateReport from '@alga-psa/sla/components/reports/SlaBreachRateReport';
import { getEmailChannelHealthReport, getTeamPerformanceReport, getTicketAgingReport, getTicketWorkloadReport, getTimeUtilizationReport } from '@alga-psa/reporting/actions/helpdeskReportActions';
import { getSlaBreachRateReport } from '@alga-psa/sla/actions/slaBreachReportActions';

vi.mock('@alga-psa/reporting/actions/helpdeskReportActions', () => ({
  getEmailChannelHealthReport: vi.fn(),
  getTeamPerformanceReport: vi.fn(),
  getTicketAgingReport: vi.fn(),
  getTicketWorkloadReport: vi.fn(),
  getTimeUtilizationReport: vi.fn(),
}));
vi.mock('@alga-psa/sla/actions/slaBreachReportActions', () => ({
  getSlaBreachRateReport: vi.fn(),
  getSlaBreachedTickets: vi.fn(),
}));
vi.mock('@alga-psa/ui/lib/i18n/client', () => {
  const t = (key: string, options?: Record<string, unknown>) =>
    String(options?.defaultValue ?? key).replace(/{{(\w+)}}/g, (_, token) => String(options?.[token] ?? ''));
  return {
    useTranslation: () => ({ t }),
    useFormatters: () => ({ formatCalendarDate: (day: string) => day, formatNumber: (value: number) => value.toFixed(1) }),
  };
});

afterEach(cleanup);

it('links zero counts and includes the entire bucket bar in the link', () => {
  const metric = '/msp/tickets?reportScope=client&reportWhere=created';
  const bucket = '/msp/tickets?reportScope=client&reportWhere=older';
  render(<>
    <MetricCard label="Created" value={0} href={metric} />
    <MetricCard label="Other metric" value={0} />
    <BucketList title="Aging" buckets={[{ label: 'Older tickets', count: 0, href: bucket }]} emptyText="Empty" />
  </>);
  expect(screen.getByRole('link', { name: 'Created 0' }).getAttribute('href')).toBe(metric);
  const link = screen.getByRole('link', { name: 'Older tickets 0' });
  expect(link.getAttribute('href')).toBe(bucket);
  expect(within(link).getByText('0')).toBeTruthy();
  expect(link.querySelector('[aria-hidden="true"]')).toBeTruthy();
  expect(screen.queryByRole('link', { name: 'Other metric 0' })).toBeNull();
});

it.each([2, 0])('links an overall email ticket count of %i and preserves channel links', async (ticketCount) => {
  const href = '/msp/tickets?reportWhere=email-window';
  vi.mocked(getEmailChannelHealthReport).mockResolvedValue({
    range: null, rangeDays: 30, ticketsHref: href, byStatus: [],
    avgTicketCreationHref: ticketCount ? `${href}-sample` : undefined,
    summary: {
      totalChannels: 2, activeChannels: 2, healthyChannels: 2, problemChannels: 0,
      processedEmails: 4, ticketsCreated: ticketCount, failedEmails: 0, avgProcessingMinutes: null, avgTicketCreationMinutes: ticketCount ? 15 : null,
    },
    channels: ['Intake', 'Empty'].map((providerName, index) => ({
      providerId: providerName, providerName, mailbox: '', providerType: 'google', isActive: true,
      status: 'connected', processedEmails: index ? 0 : 4, ticketsCreated: index ? 0 : ticketCount,
      avgTicketCreationMinutes: index || !ticketCount ? null : 12, lastSyncAt: '', ticketsHref: `${href}-${index}`,
      avgTicketCreationHref: index || !ticketCount ? undefined : `${href}-sample-0`,
    })),
  });
  render(<EmailChannelHealthView range={30} />);
  expect((await screen.findByRole('link', { name: `Tickets from email ${ticketCount}` })).getAttribute('href')).toBe(href);
  const [intake, empty] = ['Intake', 'Empty'].map(provider =>
    screen.getAllByText(provider)[0].closest('tr')!,
  );
  expect(within(intake).getByRole('link', { name: String(ticketCount) }).getAttribute('href')).toBe(`${href}-0`);
  expect(within(empty).getByRole('link', { name: '0' }).getAttribute('href')).toBe(`${href}-1`);
  if (ticketCount) {
    expect(screen.getByRole('link', { name: 'Avg. email-to-ticket time 15m' }).getAttribute('href')).toBe(`${href}-sample`);
    expect(within(intake).getByRole('link', { name: '12m' }).getAttribute('href')).toBe(`${href}-sample-0`);
  }
  expect(within(empty).getByText('n/a')).toBeTruthy();
  expect(within(empty).queryByRole('link', { name: 'n/a' })).toBeNull();
});

it.each(['no ticket read', 'hidden ticket fields', 'unrestricted ticket read'] as const)(
  'preserves email figures across screen, print, and CSV with %s',
  async profile => {
    const available = profile === 'unrestricted ticket read';
    const href = '/msp/tickets?reportWhere=email-window';
    const report = {
      range: null, rangeDays: 30, byStatus: [{ label: 'success', count: 6 }, { label: 'failed', count: 1 }],
      ticketsHref: available ? href : undefined,
      avgTicketCreationHref: available ? `${href}-measured` : undefined,
      summary: {
        totalChannels: 3, activeChannels: 3, healthyChannels: 3, problemChannels: 0,
        processedEmails: 7, ticketsCreated: available ? 5 : null, failedEmails: 1,
        avgProcessingMinutes: 3274.097222222222, avgTicketCreationMinutes: available ? 35 : null,
      },
      channels: [
        { providerName: 'Intake', processedEmails: 4, failedEmails: 1, tickets: 3, average: 20 },
        { providerName: 'Support', processedEmails: 3, failedEmails: 0, tickets: 3, average: 57.5 },
        { providerName: 'Empty', processedEmails: 0, failedEmails: 0, tickets: 0, average: null },
      ].map(({ providerName, processedEmails, failedEmails, tickets, average }) => ({
        providerId: providerName, providerName, mailbox: `${providerName.toLowerCase()}@example.test`, providerType: 'google',
        isActive: true, status: 'connected', processedEmails, failedEmails, lastSyncAt: '',
        ticketsCreated: available ? tickets : null, avgTicketCreationMinutes: available ? average : null,
        ticketsHref: available ? `${href}-${providerName}` : undefined,
        avgTicketCreationHref: available && average !== null ? `${href}-${providerName}-measured` : undefined,
      })),
    };
    vi.mocked(getEmailChannelHealthReport).mockResolvedValue(report);
    const { container } = render(<EmailChannelHealthView range={30} />);
    await screen.findAllByText('Emails processed');

    for (const [label, value] of [
      ['Emails processed', '7'], ['Failed emails', '1'], ['Avg. processing time', '54h 34m'],
      ['Tickets from email', available ? '5' : 'n/a'], ['Avg. email-to-ticket time', available ? '35m' : 'n/a'],
    ]) {
      const metrics = screen.getAllByText(label);
      expect(metrics).toHaveLength(2);
      for (const metric of metrics) {
        expect(within(metric.parentElement!).getByText(value)).toBeTruthy();
      }
    }

    const print = container.querySelector('.app-print-root')!;
    expect(print.querySelector('a')).toBeNull();
    for (const [channel, screenAverage] of [
      [report.channels[0], '20m'], [report.channels[1], '58m'], [report.channels[2], 'n/a'],
    ] as const) {
      const rows = screen.getAllByText(channel.providerName).map(label => label.closest('tr')!);
      expect(rows).toHaveLength(2);
      for (const row of rows) {
        expect(within(row).getAllByRole('cell').slice(2).map(cell => cell.textContent)).toEqual([
          String(channel.processedEmails), String(channel.ticketsCreated ?? 'n/a'),
          String(channel.failedEmails), available ? screenAverage : 'n/a',
        ]);
      }
      expect(within(rows[0]).queryAllByRole('link').map(link => link.getAttribute('href')))
        .toEqual([channel.ticketsHref, channel.avgTicketCreationHref].filter(Boolean));
    }
    if (available) {
      expect(screen.getByRole('link', { name: 'Tickets from email 5' }).getAttribute('href')).toBe(href);
      expect(screen.getByRole('link', { name: 'Avg. email-to-ticket time 35m' }).getAttribute('href')).toBe(`${href}-measured`);
    } else {
      expect(screen.queryByRole('link')).toBeNull();
    }

    const csv = toCsv(buildEmailCsv(report, (key, options) => String(options?.defaultValue ?? key)));
    expect(csv).toContain('Emails processed,7');
    expect(csv).toContain('Failed emails,1');
    expect(csv).toContain('Avg. processing time,3274.097222222222');
    expect(csv).toContain(`Tickets from email,${available ? 5 : 'n/a'}`);
    expect(csv).toContain(`Avg. email-to-ticket time,${available ? 35 : 'n/a'}`);
    expect(csv).toContain(`intake@example.test,Intake,connected,4,${available ? '3,1,20' : 'n/a,1,n/a'}`);
    expect(csv).toContain(`support@example.test,Support,connected,3,${available ? '3,0,57.5' : 'n/a,0,n/a'}`);
    expect(csv).toContain(`empty@example.test,Empty,connected,0,${available ? 0 : 'n/a'},0,n/a`);
    expect(csv).not.toContain(href);
  },
);

it('shows the Ticket entry count on the link to the readable tickets', async () => {
  const href = '/msp/tickets?reportScope=client&reportWhere=time-window';
  vi.mocked(getTimeUtilizationReport).mockResolvedValue({
    range: null, rangeDays: 30, rosterScope: 'self', byUser: [], byService: [],
    summary: { entries: 5, totalHours: 5, billableHours: 2.5, nonBillableHours: 2.5, billablePercent: 50 },
    byWorkType: [{ label: 'Ticket', count: 4, href }, { label: 'Other', count: 1 }],
  });
  render(<TimeUtilizationView range={30} />);
  const ticket = await screen.findByRole('link', { name: 'Ticket 4' });
  expect(ticket.getAttribute('href')).toBe(href);
  expect(screen.getByText('The Ticket count shows time entries. Open it to see each readable ticket once.')).toBeTruthy();
  expect(screen.queryByRole('link', { name: 'Other 1' })).toBeNull();
});

it.each([2, 0])('links %i active assignees to the assigned activity population', async activeAssignees => {
  const href = '/msp/tickets?reportScope=roster&reportWhere=team-activity';
  vi.mocked(getTeamPerformanceReport).mockResolvedValue({
    range: null, rangeDays: 30, rosterScope: 'all',
    summary: { activeAssignees, createdTickets: 0, closedTickets: 0, openAssignedTickets: 0, avgResolutionHours: null },
    summaryLinks: { activeAssignees: href },
    byAssignee: [], openByAssignee: [], closedByAssignee: [],
  });
  render(<TeamPerformanceView range={30} />);
  expect((await screen.findByRole('link', { name: `Active assignees ${activeAssignees}` })).getAttribute('href')).toBe(href);
});

it('links SLA breach percentages to the matching measured count for both dimensions and totals', async () => {
  const measured = (key: string) => `/msp/tickets?reportWhere=${key}-measured`;
  const breached = (key: string) => `/msp/tickets?reportWhere=${key}-breached`;
  const outcome = (key: string, total: number, failures: number) => ({
    total, breached: failures, met: total - failures, breachRate: total === 0 ? null : failures / total * 100,
    links: { measured: measured(key), breached: breached(key) },
  });
  vi.mocked(getSlaBreachRateReport).mockImplementation(async ({ dimension }) => {
    const bucket = dimension === 'technician' ? 'Technician A' : 'Client A';
    return {
      dimension, range: null, rangeDays: 30,
      rows: [
        { dimensionId: 'a', dimensionName: bucket, ticketCount: 4,
          response: outcome(`${dimension}-response`, 2, 1), resolution: outcome(`${dimension}-resolution`, 4, 1) },
        { dimensionId: 'b', dimensionName: 'Second bucket', ticketCount: 1,
          response: outcome('second-response', 1, 0), resolution: outcome('second-resolution', 0, 0) },
      ],
      totals: {
        ticketCount: 5, response: outcome('total-response', 3, 1), resolution: outcome('total-resolution', 4, 1),
      },
    };
  });

  render(<SlaBreachRateReport />);
  for (const [dimension, label] of [['technician', 'Technician A'], ['client', 'Client A']]) {
    const row = (await screen.findByRole('button', { name: label })).closest('tr')!;
    expect(within(row).getByRole('link', { name: '50.0%' }).getAttribute('href')).toBe(measured(`${dimension}-response`));
    expect(within(row).getByRole('link', { name: '25.0%' }).getAttribute('href')).toBe(measured(`${dimension}-resolution`));
    expect(within(row).getByRole('link', { name: '2 measured' }).getAttribute('href')).toBe(measured(`${dimension}-response`));
    expect(within(row).getAllByRole('link', { name: '1 breached' }).map(link => link.getAttribute('href')))
      .toEqual([breached(`${dimension}-response`), breached(`${dimension}-resolution`)]);
    const totals = within(row.closest('table')!).getByText('Total').closest('tr')!;
    expect(within(totals).getByRole('link', { name: '33.3%' }).getAttribute('href')).toBe(measured('total-response'));
    expect(within(totals).getByRole('link', { name: '25.0%' }).getAttribute('href')).toBe(measured('total-resolution'));
    const second = screen.getByRole('button', { name: 'Second bucket' }).closest('tr')!;
    expect(within(second).getByRole('link', { name: '0.0%' }).getAttribute('href')).toBe(measured('second-response'));
    expect(within(second).getByText('Not measured')).toBeTruthy();
    expect(within(second).queryByRole('link', { name: 'Not measured' })).toBeNull();
    if (dimension === 'technician') fireEvent.click(screen.getByRole('button', { name: 'Client' }));
  }
});

const refusal = 'Permission denied: Ticket reports are unavailable when your access policy hides ticket fields.';

it.each([
  ['ticket-workload-no-access', getTicketWorkloadReport, () => <TicketWorkloadView range={30} />],
  ['ticket-aging-no-access', getTicketAgingReport, () => <TicketAgingView range={30} />],
  ['team-performance-no-access', getTeamPerformanceReport, () => <TeamPerformanceView range={30} />],
  ['sla-breach-no-access', getSlaBreachRateReport, () => <SlaBreachRateReport range={30} />],
] as const)('shows a refused reader a plain message, not an error state (%s)', async (id, action, view) => {
  vi.mocked(action).mockResolvedValue({ permissionError: refusal });
  const { container } = render(view());
  const message = await screen.findByText(refusal);
  expect(message.id).toBe(id);
  expect(message.className).not.toContain('destructive');
  expect(container.querySelector('table')).toBeNull();
});
