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
const imports = vi.hoisted(() => ({
  getAvailableReferenceData: vi.fn(),
  checkImportConflicts: vi.fn(),
  importReferenceData: vi.fn(),
}));
vi.mock('../../actions/referenceDataActions', () => imports);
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

it.each(['ticket', 'project_task'])('requires a selection before importing %s priorities', async (item_type) => {
  vi.clearAllMocks();
  imports.getAvailableReferenceData.mockResolvedValue([{ priority_id: 'standard', priority_name: 'Urgent' }]);
  imports.checkImportConflicts.mockResolvedValue([]);
  imports.importReferenceData.mockReturnValue(new Promise(() => {}));
  render(<PrioritySettings initialPriorityType={item_type} />);
  fireEvent.click(screen.getByText('ticketing.priorities.actions.importStandard'));
  const submit = await screen.findByRole<HTMLButtonElement>('button', { name: 'ticketing.priorities.import.submit' });
  expect(submit.disabled).toBe(false);
  fireEvent.click(submit);
  fireEvent.submit(submit.form!);
  expect(screen.getByRole('button', { name: 'ticketing.priorities.title.' + (item_type === 'ticket' ? 'ticket' : 'projectTask') })).toBeTruthy();
  expect(imports.checkImportConflicts).not.toHaveBeenCalled();
  expect(imports.importReferenceData).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText('Urgent'));
  fireEvent.submit(submit.form!);
  fireEvent.submit(submit.form!);
  await vi.waitFor(() => expect(imports.importReferenceData).toHaveBeenCalledExactlyOnceWith('priorities', ['standard'], { item_type }));
  expect(imports.checkImportConflicts).toHaveBeenCalledExactlyOnceWith('priorities', ['standard'], { item_type });
});
