// @vitest-environment jsdom
import React from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import PrioritySettings from './PrioritySettings';
import { createPriority, updatePriority } from '../../actions/priorityActions';

vi.mock('../../actions/priorityActions', () => ({
  getAllPriorities: async () => [{ priority_id: 'p1', priority_name: 'High', item_type: 'ticket', order_number: 2 }],
  hasItilPriorityBoards: async () => false,
  createPriority: vi.fn(),
  updatePriority: vi.fn(),
}));
vi.mock('../../actions/referenceDataActions', () => ({}));
vi.mock('@alga-psa/ui', () => ({ DeleteEntityDialog: () => null }));
vi.mock('@alga-psa/ui/lib/i18n/client', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
  useOptionalI18n: () => null,
}));
vi.mock('@alga-psa/ui/components/Dialog', () => ({
  Dialog: ({ children, footer, isOpen }: any) => isOpen ? <>{children}{footer}</> : null,
  DialogContent: ({ children }: React.PropsWithChildren) => <>{children}</>,
}));
vi.mock('@alga-psa/ui/components/DataTable', () => ({
  DataTable: ({ data, columns }: any) => data.length ? columns.at(-1).render(null, data[0]) : null,
}));
vi.mock('@alga-psa/ui/components/DropdownMenu', () => ({
  DropdownMenu: React.Fragment,
  DropdownMenuTrigger: () => null,
  DropdownMenuContent: React.Fragment,
  DropdownMenuItem: ({ children, onClick }: any) => <button onClick={onClick}>{children}</button>,
}));
vi.mock('@alga-psa/ui/components/ColorPicker', () => ({ default: () => null }));
vi.mock('@alga-psa/ui/components/CreateButton', () => ({
  CreateButton: ({ label, onClick }: any) => <button onClick={onClick}>{label}</button>,
}));

afterEach(cleanup);

it.each(['addPriority', 'edit'])('blocks a blank name on %s and links the field', async (action) => {
  render(<PrioritySettings />);
  await screen.findByText('ticketing.priorities.actions.edit');
  fireEvent.click(screen.getByText('ticketing.priorities.actions.' + action));
  const name = screen.getByPlaceholderText('ticketing.priorities.fields.priorityName.placeholder');
  fireEvent.change(name, { target: { value: '   ' } });
  fireEvent.submit(name.closest('form')!);
  expect(screen.getByRole('button', { name: 'ticketing.priorities.fields.priorityName.label' })).toBeTruthy();
  expect(createPriority).not.toHaveBeenCalled();
  expect(updatePriority).not.toHaveBeenCalled();
});
