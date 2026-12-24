/** @vitest-environment jsdom */
import React from 'react';
import { render, screen, within } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import type { ColumnDefinition } from '@alga-psa/types';
import { MyRequestsTable, type MyRequestsTableRow } from './MyRequestsTable';

vi.mock('@alga-psa/ui/lib/i18n/client', () => ({ useFormatters: () => ({ locale: 'en' }) }));
vi.mock('@alga-psa/ui/components/DataTable', () => ({
  DataTable: ({ data, columns }: { data: MyRequestsTableRow[]; columns: ColumnDefinition<MyRequestsTableRow>[] }) => (
    <table>
      <tbody>
        {data.map((row, index) => (
          <tr key={row.submission_id}>
            <th>{row.request_name}</th>
            <td>{columns.find(column => column.dataIndex === 'execution_status')?.render?.(row.execution_status, row, index)}</td>
          </tr>
        ))}
      </tbody>
    </table>
  ),
}));

it('leaves hidden status empty in the shared My Requests and recent requests table', () => {
  const labels = {
    request: 'Request', submitted: 'Submitted', status: 'Status', ticket: 'Ticket',
    noTicket: 'No ticket', details: 'Details', view: 'View', viewTicket: 'View ticket', unknownDate: 'Unknown date',
    statuses: { pending: 'Pending', succeeded: 'Succeeded', failed: 'Failed', cancelled: 'Cancelled' },
  };
  const makeRow = (name: string, execution_status?: MyRequestsTableRow['execution_status']) => ({
    submission_id: name, request_name: name, submitted_at: '2026-12-21T14:30:00Z', execution_status,
  });
  render(<MyRequestsTable labels={labels} rows={[
    makeRow('Masked request A'), makeRow('Masked request B'), makeRow('Pending request', 'pending'),
    makeRow('Successful request', 'succeeded'), makeRow('Failed request', 'failed'), makeRow('Cancelled request', 'cancelled'),
  ]} />);
  for (const name of ['Masked request A', 'Masked request B']) {
    expect(within(screen.getByRole('row', { name })).getByRole('cell')).toBeEmptyDOMElement();
  }
  for (const status of Object.values(labels.statuses)) expect(screen.getByText(status)).toBeInTheDocument();
});
