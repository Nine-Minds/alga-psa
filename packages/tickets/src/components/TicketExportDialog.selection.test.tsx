import React from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { exportTicketsToCSV } from '../actions/ticketExportActions';
import TicketExportDialog from './TicketExportDialog';

vi.mock('../actions/ticketExportActions', () => ({ exportTicketsToCSV: vi.fn() }));

it('rejects an empty ticket selection even with all export columns selected', () => {
  render(<TicketExportDialog isOpen onClose={vi.fn()} filters={{ boardFilterState: 'active' }} totalCount={20} selectedTicketIds={[]} />);
  fireEvent.click(screen.getByRole('button', { name: /Export .* ticket$/ }));
  expect(screen.getByText('Select ticket(s) to export').closest('[data-form-error-summary]')).toBeTruthy();
  expect(exportTicketsToCSV).not.toHaveBeenCalled();
});
