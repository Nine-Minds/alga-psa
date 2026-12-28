// @vitest-environment jsdom
import React from 'react';
import { render, screen, within } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { MetricCard } from './reportPrimitives';
import { BucketList } from './modules/reportShared';

import EmailChannelHealthView from './modules/EmailChannelHealthReport';
import { getEmailChannelHealthReport } from '@alga-psa/reporting/actions/helpdeskReportActions';

vi.mock('@alga-psa/reporting/actions/helpdeskReportActions', () => ({ getEmailChannelHealthReport: vi.fn() }));
vi.mock('@alga-psa/ui/lib/i18n/client', () => {
  const t = (key: string, options?: { defaultValue?: string }) => options?.defaultValue ?? key;
  return {
    useTranslation: () => ({ t }),
    useFormatters: () => ({ formatCalendarDate: (day: string) => day }),
  };
});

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

it('links the Email Channel Health summary and each channel count, including zero', async () => {
  const href = '/msp/tickets?reportWhere=email-window';
  vi.mocked(getEmailChannelHealthReport).mockResolvedValue({
    range: null, rangeDays: 30, ticketsHref: href, byStatus: [],
    summary: {
      totalChannels: 2, activeChannels: 2, healthyChannels: 2, problemChannels: 0,
      processedEmails: 4, ticketsCreated: 2, failedEmails: 0, avgProcessingMinutes: null, avgTicketCreationMinutes: null,
    },
    channels: ['Intake', 'Empty'].map((providerName, index) => ({
      providerId: providerName, providerName, mailbox: '', providerType: 'google', isActive: true,
      status: 'connected', processedEmails: index ? 0 : 4, ticketsCreated: index ? 0 : 2,
      avgTicketCreationMinutes: null, lastSyncAt: '', ticketsHref: `${href}-${index}`,
    })),
  });
  render(<EmailChannelHealthView range={30} />);
  expect((await screen.findByRole('link', { name: 'Tickets from email 2' })).getAttribute('href')).toBe(href);
  expect(screen.getByRole('link', { name: '2' }).getAttribute('href')).toBe(`${href}-0`);
  expect(screen.getByRole('link', { name: '0' }).getAttribute('href')).toBe(`${href}-1`);
});
