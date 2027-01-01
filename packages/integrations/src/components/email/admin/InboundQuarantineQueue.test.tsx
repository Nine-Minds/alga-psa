// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import path from 'node:path';
import React from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ColumnDefinition } from '@alga-psa/types';
import { computeColumnFit, getColumnLayout } from '@alga-psa/ui/components/dataTableColumnFit';
import { InboundQuarantineQueue } from './InboundQuarantineQueue';

const { tableProps, listInboundQuarantineMock, dismissInboundQuarantineMock } = vi.hoisted(() => ({
  tableProps: { columns: [] as ColumnDefinition<any>[] },
  listInboundQuarantineMock: vi.fn(),
  dismissInboundQuarantineMock: vi.fn(),
}));

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn() }),
  useSearchParams: () => new URLSearchParams(window.location.search),
}));

vi.mock('../../../actions/email-actions/inboundQuarantineActions', () => ({
  listInboundQuarantine: listInboundQuarantineMock,
  dismissInboundQuarantine: dismissInboundQuarantineMock,
}));

vi.mock('@alga-psa/ui/lib/i18n/client', () => ({
  useTranslation: () => ({
    t: (key: string, options?: { defaultValue?: string }) => options?.defaultValue || key,
  }),
  useFormatters: () => ({
    formatDate: (value: string) => `formatted:${value}`,
  }),
}));

vi.mock('react-hot-toast', () => ({ default: { success: vi.fn(), error: vi.fn() } }));

vi.mock('next/link', () => ({
  default: ({ href, children, ...props }: any) => <a href={href} {...props}>{children}</a>,
}));

vi.mock('@alga-psa/ui/components/CustomSelect', () => ({
  default: ({ id, options = [] }: any) => (
    <div id={id}>
      {options.map((option: { value: string }) => <span key={option.value} data-value={option.value} />)}
    </div>
  ),
}));

// DataTable stays real on purpose: the column definitions are what this test exercises.
vi.mock('@alga-psa/ui/components/DataTable', async (importOriginal) => {
  const { DataTable } = await importOriginal<typeof import('@alga-psa/ui/components/DataTable')>();
  return {
    DataTable: (props: React.ComponentProps<typeof DataTable>) => {
      tableProps.columns = props.columns;
      return <DataTable {...props} />;
    },
  };
});

const ROW_ID = '11111111-1111-4111-8111-111111111111';
const TICKET_ID = '22222222-2222-4222-8222-222222222222';

function makeRow(overrides: Record<string, unknown> = {}) {
  return {
    id: ROW_ID,
    providerId: 'provider-1',
    mailbox: 'support@msp.example',
    sender: 'outsider@elsewhere.example',
    subject: '',
    reason: 'sender_not_on_ticket',
    ticketId: TICKET_ID,
    ticketNumber: 'T-1042',
    receivedAt: '2026-11-14T10:00:00.000Z',
    quarantinedAt: '2026-11-14T10:00:01.000Z',
    status: 'open',
    dismissedAt: null,
    ...overrides,
  };
}

describe('InboundQuarantineQueue', () => {
  beforeEach(() => {
    listInboundQuarantineMock.mockReset();
    dismissInboundQuarantineMock.mockReset();
  });

  afterEach(() => {
    vi.clearAllMocks();
    window.history.replaceState(null, '', '/');
  });

  it('renders each column through its render function: ticket number link, subject fallback, date, dismiss', async () => {
    listInboundQuarantineMock.mockResolvedValue({
      rows: [makeRow()],
      total: 1,
      mailboxes: [{ providerId: 'provider-1', mailbox: 'support@msp.example' }],
    });

    render(<InboundQuarantineQueue />);

    await waitFor(() => expect(screen.getAllByText('outsider@elsewhere.example').length).toBeGreaterThan(0));

    const ticketLink = screen.getAllByText('T-1042').find((el) => el.tagName === 'A');
    expect(ticketLink).toBeDefined();
    expect(ticketLink!.getAttribute('href')).toBe(`/msp/tickets/${TICKET_ID}`);
    // The matched ticket shows as its number, never the raw id.
    expect(document.body.textContent).not.toContain(TICKET_ID);

    expect(screen.getAllByText('(no subject)').length).toBeGreaterThan(0);
    expect(screen.getAllByText('formatted:2026-11-14T10:00:00.000Z').length).toBeGreaterThan(0);

    dismissInboundQuarantineMock.mockResolvedValue({ success: true });
    fireEvent.click(screen.getAllByRole('button', { name: 'Dismiss' })[0]);
    await waitFor(() => expect(dismissInboundQuarantineMock).toHaveBeenCalledWith(ROW_ID));
  });

  it('omits the dismiss action and ticket link for dismissed rows without a ticket', async () => {
    listInboundQuarantineMock.mockResolvedValue({
      rows: [makeRow({ status: 'dismissed', ticketId: null, ticketNumber: null, subject: 'Hello' })],
      total: 1,
      mailboxes: [],
    });

    window.history.replaceState(null, '', '/msp/settings/email/quarantine?status=dismissed');
    render(<InboundQuarantineQueue />);

    await waitFor(() => expect(screen.getAllByText('Hello').length).toBeGreaterThan(0));
    expect(screen.queryAllByRole('button', { name: 'Dismiss' })).toHaveLength(0);
    expect(document.querySelector('a[href^="/msp/tickets/"]')).toBeNull();
  });

  it('opens with the open entries of every ticket', async () => {
    listInboundQuarantineMock.mockResolvedValue({ rows: [makeRow()], total: 1, mailboxes: [] });
    render(<InboundQuarantineQueue />);
    await waitFor(() => expect(listInboundQuarantineMock).toHaveBeenCalledExactlyOnceWith({
      providerId: undefined, reason: undefined, status: 'open', ticketId: undefined, page: 1, pageSize: 25,
    }));
    expect(screen.queryByText('Filtered to one ticket')).not.toBeInTheDocument();
  });

  it('shows the ticket of a link as a chip and lists every ticket once it is removed', async () => {
    window.history.replaceState(null, '', `/msp/settings/email/quarantine?ticketId=${TICKET_ID}&status=all`);
    listInboundQuarantineMock.mockResolvedValue({ rows: [makeRow()], total: 1, mailboxes: [] });
    render(<InboundQuarantineQueue />);
    await waitFor(() => expect(listInboundQuarantineMock).toHaveBeenCalledWith(
      expect.objectContaining({ ticketId: TICKET_ID, status: undefined }),
    ));

    expect(screen.getByText('Filtered to one ticket')).toBeInTheDocument();
    fireEvent.click(document.getElementById('inbound-quarantine-filter-ticket-id-remove')!);
    await waitFor(() => expect(listInboundQuarantineMock).toHaveBeenLastCalledWith(
      expect.objectContaining({ ticketId: undefined, status: undefined }),
    ));
    expect(window.location.search).toBe('?status=all');
  });

  it('offers only the existing status filters', async () => {
    listInboundQuarantineMock.mockResolvedValue({ rows: [], total: 0, mailboxes: [] });
    render(<InboundQuarantineQueue />);
    await waitFor(() => expect(listInboundQuarantineMock).toHaveBeenCalled());

    const options = document.querySelectorAll('#inbound-quarantine-filter-status [data-value]');
    expect(Array.from(options, (option) => option.getAttribute('data-value'))).toEqual(['all', 'open', 'dismissed']);
  });

  it('offers no conversation reason in the Reason filter', async () => {
    listInboundQuarantineMock.mockResolvedValue({ rows: [], total: 0, mailboxes: [] });
    render(<InboundQuarantineQueue />);
    await waitFor(() => expect(listInboundQuarantineMock).toHaveBeenCalled());

    const options = document.querySelectorAll('#inbound-quarantine-filter-reason [data-value]');
    expect(Array.from(options, (option) => option.getAttribute('data-value'))).toEqual([
      'all',
      'unauthorized_thread_header_sender',
      'reply_outside_sender_audience',
      'co_managed_token_refused',
      'co_managed_token_unserved',
      'co_managed_sender_unauthenticated',
    ]);
  });

  it.each(['en', 'af', 'de', 'es', 'fr', 'it', 'nl', 'pl', 'pt', 'sv', 'xx', 'yy'])(
    'labels the held conversation reply reasons in %s',
    (locale) => {
      const file = path.resolve(__dirname, `../../../../../../server/public/locales/${locale}/msp/email-providers.json`);
      const { reasons } = JSON.parse(readFileSync(file, 'utf8')).quarantine;
      for (const reason of [
        'conversation_reply_evidence_invalid',
        'conversation_reply_sender_unauthenticated',
        'conversation_reply_identity_conflict',
        'conversation_reply_follow_up_unavailable',
      ]) {
        expect(reasons[reason], reason).toEqual(expect.any(String));
        expect(reasons[reason], reason).not.toBe(reason);
      }
    },
  );

  // About 1126px is left for the table in a 1440px window, 15px less with a scrollbar.
  it.each([1111, 1126])('shows all eight columns at %ipx', async (width) => {
    listInboundQuarantineMock.mockResolvedValue({ rows: [makeRow()], total: 1, mailboxes: [] });

    render(<InboundQuarantineQueue />);

    await waitFor(() => expect(screen.getAllByText('T-1042').length).toBeGreaterThan(0));
    const { visibleColumnIds } = computeColumnFit(
      tableProps.columns,
      width,
      getColumnLayout(tableProps.columns, width)
    );
    expect(visibleColumnIds).toHaveLength(8);
  });
});
