/** @vitest-environment jsdom */
import React, { act } from 'react';
import { hydrateRoot } from 'react-dom/client';
import { renderToString } from 'react-dom/server';
import { cleanup, render, screen } from '@testing-library/react';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { countryDateFormat } from '@alga-psa/core/i18n/countryDateFormat';
import { DateFormatProvider } from '@alga-psa/ui/lib/dateFormat/useDateFormat';

import { MyRequestsTable } from '../MyRequestsTable';
import { RequestDateTime } from './RequestDateTime';
import MyRequestDetailPage from './page';
import ServiceRequestsPage from '../../page';

// The shared setup stubs these hooks; the page and the list have to agree through the real ones.
vi.mock('@alga-psa/ui/lib/i18n/client', async (importOriginal) => importOriginal());

const getDetail = vi.fn();
const readCatalogSubmissions = vi.fn();
vi.mock('../actions', () => ({
  getMyServiceRequestSubmissionDetailAction: (...args: unknown[]) => getDetail(...args),
  getMyServiceRequestLinkedTicketAction: async () => null,
}));
vi.mock('../../actions', () => ({
  listRequestServiceCatalogGroupsAction: async () => [],
}));
vi.mock('../../catalogSubmissionReads', () => ({
  readMyCatalogSubmissions: (...args: unknown[]) => readCatalogSubmissions(...args),
}));
vi.mock('@/lib/serverProductRouteGuard', () => ({
  enforceServerProductRoute: async () => null,
}));
vi.mock('next/navigation', () => ({
  notFound: vi.fn(),
  useRouter: () => ({ push: vi.fn(), back: vi.fn(), replace: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
}));

// Both instants fall on Dec 28 in UTC and on Dec 27 in New York.
const SUBMITTED = '2026-12-28T01:05:00.000Z';
const UPDATED = '2026-12-28T02:20:00.000Z';

const labels = {
  request: 'Request', unnamedRequest: 'Unnamed request', submitted: 'Submitted', status: 'Status', ticket: 'Ticket',
  noTicket: 'No ticket', details: 'Details', view: 'View', viewTicket: 'View ticket', unknownDate: 'Unknown date',
  lastUpdated: 'Last updated', unknownTicketStatus: 'Status unavailable',
  statuses: { pending: 'Pending', succeeded: 'Succeeded', failed: 'Failed', cancelled: 'Cancelled', awaiting_payment: 'Waiting for payment', unpaid: 'Not paid' },
};
const row = {
  submission_id: 'submission-1',
  request_name: 'Access request',
  submitted_at: SUBMITTED,
  created_ticket_id: 'ticket-1',
  ticket_updated_at: UPDATED,
};

const originalTz = process.env.TZ;
beforeAll(() => { process.env.TZ = 'America/New_York'; });
afterAll(() => {
  if (originalTz === undefined) delete process.env.TZ;
  else process.env.TZ = originalTz;
});
afterEach(cleanup);

// Intl writes a narrow no-break space before AM/PM.
const plain = (text: string | null | undefined) => text?.replace(/\s/g, ' ');

describe('request dates', () => {
  it.each([
    ['the default format', undefined, 'Dec 27, 2026, 8:05 PM', 'Dec 27, 2026, 9:20 PM'],
    ['a 24-hour country format', 'GB', 'Dec 27, 2026, 20:05', 'Dec 27, 2026, 21:20'],
  ])('reads the same local time on the detail page and in the list with %s', async (_name, country, submitted, updated) => {
    getDetail.mockResolvedValue({
      ...row,
      submitted_payload: {},
      form_schema_snapshot: { fields: [] },
      audit_events: [{ audit_id: 'created', operation: 'service_request_submission_created', timestamp: SUBMITTED }],
    });
    const format = country ? countryDateFormat(country) : undefined;
    // The server component runs in the server's zone; the render below is the viewer's browser.
    process.env.TZ = 'UTC';
    const page = await MyRequestDetailPage({ params: Promise.resolve({ submissionId: 'submission-1' }) });
    process.env.TZ = 'America/New_York';

    render(<DateFormatProvider dateFormat={format}>{page}</DateFormatProvider>);
    expect(screen.getByText(`Last updated ${updated}`)).toBeTruthy();
    expect(screen.getByText(`Submitted: ${submitted}`)).toBeTruthy();
    expect(plain(screen.getByText('Request submitted').nextElementSibling?.textContent)).toBe(submitted);
    cleanup();

    render(<DateFormatProvider dateFormat={format}><MyRequestsTable rows={[row]} labels={labels} /></DateFormatProvider>);
    expect(screen.getByText(updated)).toBeTruthy();
    expect(screen.getByText(submitted)).toBeTruthy();
  });

  it('shows the unknown-date label for a value that is not a date', () => {
    const { container } = render(<RequestDateTime sentence="lastUpdated" value="not-a-date" unknownLabel="Unknown date" />);
    expect(container.textContent).toBe('Last updated Unknown date');
  });

  it('leaves the date out of a UTC server render and hydrates to local time', async () => {
    const element = <p><RequestDateTime sentence="lastUpdated" value={UPDATED} unknownLabel="Unknown date" /></p>;
    process.env.TZ = 'UTC';
    const serverHtml = renderToString(element);
    process.env.TZ = 'America/New_York';
    const container = document.createElement('div');
    container.innerHTML = serverHtml;
    document.body.appendChild(container);
    const hydrationErrors: unknown[] = [];

    const root = await act(async () =>
      hydrateRoot(container, element, { onRecoverableError: (error) => hydrationErrors.push(error) }));

    expect(serverHtml).toBe('<p></p>');
    expect(hydrationErrors).toEqual([]);
    expect(plain(container.textContent)).toBe('Last updated Dec 27, 2026, 9:20 PM');
    act(() => root.unmount());
    container.remove();
  });

  it.each([
    ['the default format', undefined, 'Dec 27, 2026, 8:05 PM'],
    ['a 24-hour country format', 'GB', 'Dec 27, 2026, 20:05'],
  ])('renders the post-order confirmation banner with no UTC time on SSR and hydrates to local time matching list/detail (%s)', async (_name, country, submitted) => {
    readCatalogSubmissions.mockResolvedValue({
      recentSubmissions: [
        {
          submission_id: 'submission-1',
          request_name: 'Access request',
          execution_status: 'succeeded',
          submitted_at: SUBMITTED,
          created_ticket_id: null,
          ticket_number: null,
        },
      ],
      successMessage: null,
    });
    const format = country ? countryDateFormat(country) : undefined;

    process.env.TZ = 'UTC';
    const page = await ServiceRequestsPage({
      searchParams: Promise.resolve({ submitted: 'submission-1' }),
    });
    const element = <DateFormatProvider dateFormat={format}>{page}</DateFormatProvider>;
    const serverHtml = renderToString(element);

    // Server HTML rendered in UTC must not leak the UTC date/time (Dec 28 / 01:05 / 1:05 AM).
    expect(serverHtml).toContain('Access request');
    expect(serverHtml).not.toMatch(/Dec 28|01:05|1:05/);

    process.env.TZ = 'America/New_York';
    const container = document.createElement('div');
    container.innerHTML = serverHtml;
    document.body.appendChild(container);
    const hydrationErrors: unknown[] = [];

    const root = await act(async () =>
      hydrateRoot(container, element, { onRecoverableError: (error) => hydrationErrors.push(error) }));

    expect(hydrationErrors).toEqual([]);
    expect(plain(container.textContent)).toContain(`Access request, submitted ${submitted}`);
    act(() => root.unmount());
    container.remove();
  });

  it('renders only the request name in the confirmation banner when submitted_at is redacted', async () => {
    readCatalogSubmissions.mockResolvedValue({
      recentSubmissions: [
        {
          submission_id: 'submission-redacted',
          request_name: 'Access request',
          execution_status: 'succeeded',
          submitted_at: undefined,
          created_ticket_id: null,
          ticket_number: null,
        },
      ],
      successMessage: null,
    });

    const page = await ServiceRequestsPage({
      searchParams: Promise.resolve({ submitted: 'submission-redacted' }),
    });
    render(<DateFormatProvider>{page}</DateFormatProvider>);

    expect(screen.getAllByText('Access request').length).toBeGreaterThan(0);
    expect(screen.queryByText(/Access request, submitted|Unknown/)).toBeNull();
  });
});
