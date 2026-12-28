/** @vitest-environment jsdom */
import '@testing-library/jest-dom/vitest';
import { useState } from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { CLIENT_LIST_COLUMNS, normalizeListColumns } from '../lib/clientListColumns';
import { ListColumnChooser } from './ListColumnChooser';

vi.mock('@alga-psa/ui/lib/i18n/client', () => ({
  useTranslation: () => ({
    t: (key: string, options?: string | { defaultValue?: string; column?: string }) =>
      typeof options === 'string' ? options : (options?.defaultValue ?? key).replace('{{column}}', options?.column ?? ''),
  }),
}));

function ClientColumns() {
  const [columns, setColumns] = useState(() => normalizeListColumns(CLIENT_LIST_COLUMNS));
  return (
    <ListColumnChooser
      id="clients-column-chooser"
      namespace="msp/clients"
      catalog={CLIENT_LIST_COLUMNS}
      columns={columns}
      onChange={setColumns}
    />
  );
}

it('shows, moves, and hides an optional column while keeping Name required', () => {
  render(<ClientColumns />);
  fireEvent.click(screen.getByRole('button', { name: 'Columns' }));

  const columnNames = () => screen.getAllByRole<HTMLInputElement>('checkbox')
    .filter((option) => option.checked)
    .map((option) => option.labels?.[0]?.textContent);
  const email = screen.getByRole('checkbox', { name: 'Email' });
  expect(email).not.toBeChecked();
  expect(screen.getByRole('checkbox', { name: 'Name' })).toBeDisabled();
  expect(screen.queryByRole('checkbox', { name: 'Actions' })).toBeNull();

  fireEvent.click(email);
  expect(columnNames().slice(-2)).toEqual(['Tags', 'Email']);
  fireEvent.click(screen.getByRole('button', { name: 'Move Email up' }));
  expect(columnNames().slice(-2)).toEqual(['Email', 'Tags']);
  fireEvent.click(screen.getByRole('checkbox', { name: 'Email' }));
  expect(columnNames()).not.toContain('Email');
});
