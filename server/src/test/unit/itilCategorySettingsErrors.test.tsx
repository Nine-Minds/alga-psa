/** @vitest-environment jsdom */
import React from 'react';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import '@testing-library/jest-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createInstance } from 'i18next';
import { Toaster, toast } from 'react-hot-toast';
import esTickets from '../../../public/locales/es/features/tickets.json';
import esCommon from '../../../public/locales/es/common.json';
import CategoriesSettings from '@alga-psa/tickets/components/settings/CategoriesSettings';

const actions = vi.hoisted(() => ({
  getAllCategories: vi.fn(), getAllBoards: vi.fn(), getAvailableReferenceData: vi.fn(),
  checkImportConflicts: vi.fn(), importReferenceData: vi.fn(),
  validateCategoryDeletion: vi.fn(), deleteCategory: vi.fn(),
}));
const spanish = createInstance();
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }), useSearchParams: () => new URLSearchParams(window.location.search) }));
vi.mock('@alga-psa/ui/lib/i18n/client', () => ({
  useFormatters: () => ({ formatDate: String }),
  useTranslation: (namespace: string) => ({ t: spanish.getFixedT('es', namespace) }),
}));
vi.mock('@alga-psa/tickets/actions/ticketCategoryActions', () => ({
  getAllCategories: actions.getAllCategories, validateCategoryDeletion: actions.validateCategoryDeletion,
  deleteCategory: actions.deleteCategory, updateCategory: vi.fn(), copyTicketCategoriesToBoard: vi.fn(),
}));
vi.mock('@alga-psa/tickets/actions/board-actions/boardActions', () => ({ getAllBoards: actions.getAllBoards }));
vi.mock('@alga-psa/reference-data/actions/referenceDataActions', () => ({
  getAvailableReferenceData: actions.getAvailableReferenceData,
  checkImportConflicts: actions.checkImportConflicts, importReferenceData: actions.importReferenceData,
}));
vi.mock('@alga-psa/tickets/components/QuickAddCategory', () => ({ default: () => null }));
vi.mock('@alga-psa/ui', async () => ({
  DeleteEntityDialog: (await import('@alga-psa/ui/components/DeleteEntityDialog')).DeleteEntityDialog,
}));
vi.mock('@alga-psa/ui/components/CustomSelect', () => ({
  default: ({ options, value, onValueChange, placeholder }: any) => <select aria-label={placeholder}
    value={value} onChange={event => onValueChange(event.target.value)}>
    <option value="" />
    {options.map((option: any) => <option key={option.value} value={option.value}>{option.label}</option>)}
  </select>,
}));
vi.mock('@alga-psa/ui/components/DataTable', () => ({
  DataTable: ({ data, columns }: any) => <table><tbody>{data.map((row: any) =>
    <tr key={row.category_id}>{columns.map((column: any) => <td key={column.dataIndex}>
      {column.render ? column.render(row[column.dataIndex], row) : row[column.dataIndex]}
    </td>)}</tr>)}</tbody></table>,
}));
vi.mock('@alga-psa/ui/components/DropdownMenu', () => ({
  DropdownMenu: ({ children }: any) => <div>{children}</div>,
  DropdownMenuTrigger: ({ children }: any) => <>{children}</>,
  DropdownMenuContent: ({ children }: any) => <div>{children}</div>,
  DropdownMenuItem: ({ children, ...props }: any) => <button {...props}>{children}</button>,
}));

const category = { id: 'standard-hardware', category_name: 'Hardware', display_order: 1 };
const board = { board_id: 'custom-board', board_name: 'Support', category_type: 'custom' };
const allowed = { canDelete: true, dependencies: [], alternatives: [] };
const standardRefusal = {
  canDelete: false, code: 'VALIDATION_FAILED', message: 'Standard ITIL category cannot be deleted.',
  messageKey: 'features/tickets:errors.category.standardLocked', dependencies: [], alternatives: [],
};
beforeEach(async () => {
  vi.resetAllMocks();
  await spanish.init({ lng: 'es', defaultNS: 'features/tickets', resources: {
    es: { 'features/tickets': esTickets, common: esCommon },
  } });
  actions.getAllBoards.mockResolvedValue([board]);
  actions.getAllCategories.mockResolvedValue([{ category_id: 'own', category_name: 'Own', board_id: board.board_id }]);
  actions.getAvailableReferenceData.mockResolvedValue([category]);
  actions.checkImportConflicts.mockResolvedValue([]);
  actions.importReferenceData.mockResolvedValue({ imported: [category], skipped: [] });
  actions.validateCategoryDeletion.mockResolvedValue(allowed);
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => { toast.remove(); cleanup(); vi.restoreAllMocks(); });

const clickId = async (id: string) => userEvent.click(await waitFor(() => {
  const element = document.getElementById(id);
  expect(element).toBeInTheDocument();
  return element!;
}));
const renderSettings = () => render(<><Toaster /><CategoriesSettings /></>);

it('requires a category even with a valid target board before checking conflicts or importing', async () => {
  renderSettings();
  await clickId('import-categories-button');
  await userEvent.selectOptions(await screen.findByRole('combobox', {
    name: esTickets.settings.categories.targetBoardPlaceholder,
  }), board.board_id);
  await clickId('import-selected-categories');
  expect(await screen.findByText(esCommon.form.missing.selectItem)).toBeVisible();
  expect(screen.getByRole('button', { name: esTickets.settings.categories.title })).toHaveAttribute('data-field-link');
  expect(actions.checkImportConflicts).not.toHaveBeenCalled();
  expect(actions.importReferenceData).not.toHaveBeenCalled();
  const choice = screen.getByRole('checkbox', { name: category.category_name });
  expect(choice).not.toBeRequired();
  await userEvent.click(choice);
  expect(screen.queryByText(esCommon.form.missing.selectItem)).toBeNull();
  await clickId('import-selected-categories');
  await waitFor(() => expect(actions.importReferenceData).toHaveBeenCalledExactlyOnceWith(
    'categories', [category.id], { board_id: board.board_id },
  ));
});

it.each([
  { conflicts: false, kind: 'permission' }, { conflicts: true, kind: 'permission' },
  { conflicts: false, kind: 'action' }, { conflicts: true, kind: 'action' },
])('T299: $kind import refusal preserves selection and retry (conflicts=$conflicts)', async ({ conflicts, kind }) => {
  const success = vi.spyOn(toast, 'success');
  if (conflicts) actions.checkImportConflicts.mockResolvedValueOnce([
    { referenceItem: category, conflictType: 'name', existingItem: { category_name: 'Hardware' } },
  ]);
  renderSettings();
  await clickId('import-categories-button');
  await userEvent.selectOptions(await screen.findByRole('combobox', {
    name: esTickets.settings.categories.targetBoardPlaceholder,
  }), board.board_id);
  await clickId(`select-category-${category.id}-checkbox`);
  // The user can lose permission after opening the dialog and choosing the rows.
  const message = kind === 'permission' ? esTickets.errors.settings.updateDenied : esTickets.errors.category.itilBoardOwnsItsSet;
  actions.importReferenceData.mockResolvedValueOnce(kind === 'permission'
    ? { permissionError: message } : { actionError: message });
  await clickId('import-selected-categories');
  if (conflicts) {
    await userEvent.click(await screen.findByRole('radio', { name: esTickets.settings.categories.renameTo }));
    const nameInput = screen.getByDisplayValue('Hardware (2)');
    await userEvent.clear(nameInput);
    await userEvent.type(nameInput, 'Hardware renamed');
    await clickId('import-categories-with-resolutions');
  }
  expect(await screen.findByText(message)).toBeInTheDocument();
  expect(success).not.toHaveBeenCalled();
  expect(actions.getAllCategories).toHaveBeenCalledTimes(1);
  const args = ['categories', [category.id], { board_id: board.board_id }];
  if (conflicts) {
    args.push({ [category.id]: { action: 'rename', newName: 'Hardware renamed' } } as any);
    expect(screen.getByDisplayValue('Hardware renamed')).toBeInTheDocument();
    expect(screen.getByRole('radio', { name: esTickets.settings.categories.renameTo })).toBeChecked();
  } else {
    expect(document.getElementById(`select-category-${category.id}-checkbox`)).toBeChecked();
    expect(screen.getByRole('combobox', { name: esTickets.settings.categories.targetBoardPlaceholder })).toHaveValue(board.board_id);
  }
  expect(actions.importReferenceData).toHaveBeenLastCalledWith(...args);
  await clickId(conflicts ? 'import-categories-with-resolutions' : 'import-selected-categories');
  await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
  expect(actions.importReferenceData).toHaveBeenCalledTimes(2);
  expect(actions.importReferenceData).toHaveBeenLastCalledWith(...args);
  expect(success).toHaveBeenCalledTimes(1);
  expect(actions.getAllCategories).toHaveBeenCalledTimes(2);
  await clickId('import-categories-button');
  expect(document.getElementById(`select-category-${category.id}-checkbox`)).not.toBeChecked();
  expect(screen.getByRole('combobox', { name: esTickets.settings.categories.targetBoardPlaceholder })).toHaveValue('');
});

it.each(['preflight', 'delete', 'permission'] as const)('T300: renders %s deletion refusal in Spanish in the real dialog', async phase => {
  const success = vi.spyOn(toast, 'success');
  const refusal = phase === 'permission' ? {
    ...standardRefusal, code: 'PERMISSION_DENIED', message: 'Permission denied: Cannot delete ticket settings',
    messageKey: 'features/tickets:errors.category.deleteDenied',
  } : standardRefusal;
  if (phase === 'preflight') actions.validateCategoryDeletion.mockResolvedValue(refusal);
  else actions.deleteCategory.mockResolvedValue({ ...refusal, success: false });
  renderSettings();
  await clickId('delete-category-own-button');
  if (phase !== 'preflight') {
    await userEvent.click(await screen.findByRole('button', { name: esCommon.actions.delete, exact: true }));
    expect(actions.deleteCategory).toHaveBeenCalledWith('own', false);
  } else expect(actions.deleteCategory).not.toHaveBeenCalled();
  expect(await screen.findByText(phase === 'permission'
    ? esTickets.errors.category.deleteDenied : esTickets.errors.category.standardLocked)).toBeInTheDocument();
  expect(screen.queryByText(refusal.message)).not.toBeInTheDocument();
  expect(within(screen.getByRole('dialog')).queryByRole('button', { name: esCommon.actions.delete, exact: true })).not.toBeInTheDocument();
  expect(success).not.toHaveBeenCalled();
  expect(actions.getAllCategories).toHaveBeenCalledTimes(1);
});
