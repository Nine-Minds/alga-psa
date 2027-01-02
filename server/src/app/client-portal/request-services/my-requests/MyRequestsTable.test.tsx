/** @vitest-environment jsdom */
import React from 'react';
import '@testing-library/jest-dom';
import { render, screen, within } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import type { ColumnDefinition } from '@alga-psa/types';
import { MyRequestsTable, type MyRequestsTableRow } from './MyRequestsTable';

vi.mock('@alga-psa/ui/components/DataTable', () => ({
  DataTable: ({ data, columns }: { data: MyRequestsTableRow[]; columns: ColumnDefinition<MyRequestsTableRow>[] }) => (
    <table>
      <thead><tr>{columns.map(column => <th key={String(column.dataIndex)}>{column.title}</th>)}</tr></thead>
      <tbody>
        {data.map((row, index) => (
          <tr key={row.submission_id} aria-label={row.request_name}>
            {columns.map(column => {
              const field = column.dataIndex as keyof MyRequestsTableRow;
              return <td key={field}>{column.render?.(row[field], row, index)}</td>;
            })}
          </tr>
        ))}
      </tbody>
    </table>
  ),
}));

const labels = {
  request: 'Request', unnamedRequest: 'Unnamed request', submitted: 'Submitted', status: 'Status', ticket: 'Ticket',
  noTicket: 'No ticket', details: 'Details', view: 'View', viewTicket: 'View ticket', unknownDate: 'Unknown date',
  lastUpdated: 'Last updated', unknownTicketStatus: 'Status unavailable',
  statuses: { pending: 'Pending', succeeded: 'Succeeded', failed: 'Failed', cancelled: 'Cancelled', awaiting_payment: 'Waiting for payment', unpaid: 'Not paid' },
};

function cell(row: string, column: string) {
  const headers = screen.getAllByRole('columnheader');
  const index = headers.indexOf(screen.getByRole('columnheader', { name: column }));
  return within(screen.getByRole('row', { name: row })).getAllByRole('cell')[index];
}

it('leaves hidden status empty in the shared My Requests and recent requests table', () => {
  const makeRow = (name: string, execution_status?: MyRequestsTableRow['execution_status']) => ({
    submission_id: name, request_name: name, submitted_at: '2026-12-21T14:30:00Z', execution_status,
  });
  render(<MyRequestsTable labels={labels} rows={[
    makeRow('Masked request A'), makeRow('Masked request B'), makeRow('Pending request', 'pending'),
    makeRow('Successful request', 'succeeded'), makeRow('Failed request', 'failed'), makeRow('Cancelled request', 'cancelled'),
    makeRow('Unpaid request', 'unpaid'), makeRow('Awaiting request', 'awaiting_payment'),
  ]} />);
  for (const name of ['Masked request A', 'Masked request B']) {
    expect(cell(name, labels.status)).toBeEmptyDOMElement();
  }
  for (const status of Object.values(labels.statuses)) expect(screen.getByText(status)).toBeInTheDocument();
});

it('distinguishes redacted, absent and visible ticket references and leaves a hidden date empty', () => {
  const submittedAt = '2026-12-21T14:30:00Z';
  render(<MyRequestsTable labels={labels} rows={[
    { submission_id: 'hidden', request_name: 'Hidden ticket' },
    { submission_id: 'undefined', request_name: 'Undefined ticket', created_ticket_id: undefined },
    { submission_id: 'unlinked', request_name: 'No linked ticket', created_ticket_id: null },
    { submission_id: 'linked', request_name: 'Linked ticket', created_ticket_id: 'ticket-id', ticket_number: '3687', submitted_at: submittedAt, can_view_ticket_link: true,
      ticket_status_name: 'In progress', ticket_updated_at: '2026-12-22T08:00:00Z' },
    { submission_id: 'restricted', request_name: 'Restricted board', created_ticket_id: 'restricted-id',
      ticket_number: '3688', can_view_ticket_link: false, ticket_status_name: 'Closed', ticket_status_is_closed: true },
  ]} />);

  expect(cell('Restricted board', labels.ticket)).toHaveTextContent('#3688');
  expect(within(cell('Restricted board', labels.ticket)).queryByRole('link')).toBeNull();
  expect(cell('Restricted board', labels.status)).toHaveTextContent('Closed');
  expect(cell('Linked ticket', labels.status)).toHaveTextContent('In progress');
  expect(cell('Linked ticket', labels.lastUpdated)).toHaveTextContent(
    new Intl.DateTimeFormat('en', { dateStyle: 'medium', timeStyle: 'short' }).format(new Date('2026-12-22T08:00:00Z')),
  );
  expect(cell('Hidden ticket', labels.ticket)).toBeEmptyDOMElement();
  expect(cell('Undefined ticket', labels.ticket)).toBeEmptyDOMElement();
  expect(cell('No linked ticket', labels.ticket)).toHaveTextContent(labels.noTicket);
  expect(within(cell('Linked ticket', labels.ticket)).getByRole('link', { name: '#3687' }))
    .toHaveAttribute('href', '/client-portal/tickets/ticket-id');
  expect(cell('Hidden ticket', labels.submitted)).toBeEmptyDOMElement();
  const formatted = new Intl.DateTimeFormat('en', { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(submittedAt));
  // The shared formatter keeps Intl's narrow no-break space before AM/PM.
  expect(cell('Linked ticket', labels.submitted)).toHaveTextContent(formatted);
});

it('reflects submission updated_at in Last updated for non-ticket requests and picks the latest timestamp for ticketed requests', () => {
  const fmt = (iso: string) =>
    new Intl.DateTimeFormat('en', { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(iso));

  render(
    <MyRequestsTable
      labels={labels}
      rows={[
        {
          submission_id: 'license-order',
          request_name: 'License order',
          execution_status: 'succeeded',
          submitted_at: '2026-12-21T10:00:00Z',
          updated_at: '2026-12-22T15:30:00Z',
          created_ticket_id: null,
        },
        {
          submission_id: 'ticket-newer',
          request_name: 'Ticket newer',
          execution_status: 'succeeded',
          submitted_at: '2026-12-21T10:00:00Z',
          updated_at: '2026-12-21T11:00:00Z',
          ticket_updated_at: '2026-12-23T09:15:00Z',
          created_ticket_id: 'ticket-1',
        },
        {
          submission_id: 'submission-newer-than-ticket',
          request_name: 'Cancelled after ticket',
          execution_status: 'cancelled',
          submitted_at: '2026-12-21T10:00:00Z',
          updated_at: '2026-12-24T12:45:00Z',
          ticket_updated_at: '2026-12-22T09:15:00Z',
          created_ticket_id: 'ticket-2',
        },
        {
          submission_id: 'redacted-dates',
          request_name: 'Redacted dates',
          execution_status: 'succeeded',
          created_ticket_id: null,
        },
      ]}
    />
  );

  expect(cell('License order', labels.lastUpdated)).toHaveTextContent(fmt('2026-12-22T15:30:00Z'));
  expect(cell('Ticket newer', labels.lastUpdated)).toHaveTextContent(fmt('2026-12-23T09:15:00Z'));
  expect(cell('Cancelled after ticket', labels.lastUpdated)).toHaveTextContent(fmt('2026-12-24T12:45:00Z'));
  expect(cell('Redacted dates', labels.lastUpdated)).toBeEmptyDOMElement();
});
