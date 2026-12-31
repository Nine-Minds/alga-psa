/** @vitest-environment jsdom */
import React from 'react';
import { randomUUID } from 'node:crypto';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import '@testing-library/jest-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createInstance } from 'i18next';
import { toast } from 'react-hot-toast';
import { itilSqliteKnex } from '../../../../shared/test-utils/itilSqliteKnex';
import esTickets from '../../../public/locales/es/features/tickets.json';
import esCommon from '../../../public/locales/es/common.json';

const tenant = randomUUID(), userId = randomUUID();
let fixture: ReturnType<typeof itilSqliteKnex>;
let permitted = true;
const spanish = createInstance();
const translations = new Map<string, ReturnType<typeof spanish.getFixedT>>();
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }), useSearchParams: () => new URLSearchParams(window.location.search) }));
vi.mock('@alga-psa/ui/lib/i18n/client', () => ({
  useFormatters: () => ({ formatDate: String }),
  useOptionalI18n: () => null,
  useTranslation: (namespace: string) => ({ t: translations.get(namespace) }),
}));
vi.mock('@alga-psa/ui/lib/i18n/serverOnly', () => ({
  getServerTranslation: async (_locale: unknown, namespace: string) => ({ t: translations.get(namespace) }),
}));
// Keep the real auth wrapper and localization boundary; only session/permission lookup is mocked.
vi.mock('@alga-psa/auth', async () => ({
  withAuth: (await import('@alga-psa/auth/withAuth')).withAuth,
  hasPermission: async () => permitted,
}));
vi.mock('@alga-psa/auth/getCurrentUser', () => ({
  getCurrentUserWithRevocationCheck: async () => ({ user_id: userId, tenant, user_type: 'internal' }),
}));
// Category reads are board-scoped for restricted callers only; a plain MSP caller is unrestricted.
vi.mock('@alga-psa/shared/lib/boardOptionAccess', () => ({
  readableBoardIdsForOptions: vi.fn().mockResolvedValue(null),
  mayReadBoardOptions: vi.fn().mockResolvedValue(true),
}));
vi.mock('@alga-psa/db', async original => ({ ...await original<any>(),
  createTenantKnex: async () => ({ knex: fixture.db }),
}));
vi.mock('@alga-psa/core/server', () => ({ deleteEntityWithValidation: vi.fn() }));
vi.mock('@alga-psa/event-bus/publishers', () => ({ publishEvent: vi.fn() }));
vi.mock('@alga-psa/tickets/actions/board-actions/boardActions', () => ({ getAllBoards: async () => boards }));
vi.mock('@alga-psa/reference-data/actions/referenceDataActions', () => ({
  getAvailableReferenceData: async () => [{ id: 'hardware', category_name: 'Hardware' }], checkImportConflicts: vi.fn(), importReferenceData: vi.fn(),
}));
vi.mock('@alga-psa/ui', async () => ({
  DeleteEntityDialog: (await import('@alga-psa/ui/components/DeleteEntityDialog')).DeleteEntityDialog,
}));
vi.mock('@alga-psa/ui/components/CustomSelect', () => ({
  default: ({ options, value, onValueChange, placeholder, id, disabled }: any) => <select id={id}
    disabled={disabled} aria-label={placeholder} value={value} onChange={event => onValueChange(event.target.value)}>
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
import CategoriesSettings from '@alga-psa/tickets/components/settings/CategoriesSettings';
import QuickAddCategory from '@alga-psa/tickets/components/QuickAddCategory';
import { createTicketCategory, updateTicketCategory } from '@alga-psa/tickets/actions/ticketCategoryActions';

const boards = [
  { board_id: 'custom', board_name: 'Custom', category_type: 'custom', is_inactive: false },
  { board_id: 'itil', board_name: 'ITIL', category_type: 'itil', is_inactive: false },
  { board_id: 'inactive-itil', board_name: 'Inactive ITIL', category_type: 'itil', is_inactive: true },
  { board_id: 'inactive-custom', board_name: 'Inactive custom', category_type: 'custom', is_inactive: true },
];
beforeEach(async () => {
  permitted = true;
  await spanish.init({ lng: 'es', defaultNS: 'features/tickets', resources: {
    es: { 'features/tickets': esTickets, common: esCommon },
  } });
  for (const ns of ['features/tickets', 'common']) translations.set(ns, spanish.getFixedT('es', ns));
  fixture = itilSqliteKnex();
  fixture.sqlite.exec(`
    CREATE TABLE boards (tenant text, board_id text, board_name text, category_type text);
    CREATE TABLE categories (tenant text, category_id text, category_name text, display_order integer,
      board_id text, parent_category text, standard_category_id text, is_from_itil_standard integer);
  `);
  await fixture.db('boards').insert(boards.map(({ board_id, board_name, category_type }) => ({ tenant, board_id, board_name, category_type })));
  await fixture.db('categories').insert([
    { tenant, category_id: 'own', category_name: 'Own', board_id: 'custom', display_order: 1 },
    { tenant, category_id: 'retained', category_name: 'Retained', board_id: 'itil', display_order: 2 },
  ]);
});
afterEach(async () => { toast.remove(); cleanup(); vi.restoreAllMocks(); await fixture.close(); });

async function clickId(id: string) {
  await userEvent.click(await waitFor(() => {
    const element = document.getElementById(id);
    expect(element).toBeInTheDocument();
    return element!;
  }));
}

it.each(['itil', 'inactive-itil'])('T301: Settings renames and reorders a retained custom category without changing its %s board', async boardId => {
  await fixture.db('categories').where({ tenant, category_id: 'retained' }).update({ board_id: boardId });
  render(<CategoriesSettings />);
  await clickId('edit-category-retained-button');
  const dialog = within(await screen.findByRole('dialog'));
  expect(dialog.getByRole('combobox', { name: esTickets.settings.categories.selectBoard })).toHaveValue(boardId);
  await userEvent.clear(dialog.getByRole('textbox', { name: esTickets.settings.categories.categoryName }));
  await userEvent.type(dialog.getByRole('textbox', { name: esTickets.settings.categories.categoryName }), 'Renamed');
  await userEvent.clear(dialog.getByLabelText(esTickets.settings.categories.displayOrder));
  await userEvent.type(dialog.getByLabelText(esTickets.settings.categories.displayOrder), '7');
  await clickId('save-category-button');
  await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
  expect(await fixture.db('categories').where({ tenant, category_id: 'retained' }).first())
    .toMatchObject({ category_name: 'Renamed', display_order: 7, board_id: boardId });
  expect(await screen.findByText('Renamed')).toBeInTheDocument();
});

it.each(['create', 'update'])('T302: %s permission refusal runs from the real action through withAuth into the Spanish screen', async mode => {
  const success = vi.spyOn(toast, 'success');
  const onCreated = vi.fn(), onClose = vi.fn();
  const before = await fixture.db('categories').select('*');
  if (mode === 'create') {
    render(<QuickAddCategory isOpen onClose={onClose} onCategoryCreated={onCreated} boards={boards as any} preselectedBoardId="custom" />);
    await userEvent.type(document.getElementById('quick-add-category-name')!, 'New category');
  } else {
    render(<CategoriesSettings />);
    await clickId('edit-category-own-button');
    await userEvent.type(document.getElementById('category_name')!, ' renamed');
  }
  // Permission can be revoked after opening a dialog.
  permitted = false;
  await clickId(mode === 'create' ? 'quick-add-category-submit' : 'save-category-button');
  const dialog = within(screen.getByRole('dialog'));
  expect(await dialog.findByText(esTickets.errors.settings.updateDenied)).toBeInTheDocument();
  expect(dialog.queryByText('Permission denied: Cannot update ticket settings')).not.toBeInTheDocument();
  expect(success).not.toHaveBeenCalled();
  expect(onCreated).not.toHaveBeenCalled();
  expect(onClose).not.toHaveBeenCalled();
  expect(await fixture.db('categories').select('*')).toEqual(before);
});

it('T302: legacy create and update actions return the same localized permission refusal without writes', async () => {
  permitted = false;
  const before = await fixture.db('categories').select('*');
  const refusal = { permissionError: esTickets.errors.settings.updateDenied,
    messageKey: 'features/tickets:errors.settings.updateDenied' };
  expect(await createTicketCategory('Denied', 'custom')).toEqual(refusal);
  expect(await updateTicketCategory('own', { category_name: 'Denied' })).toEqual(refusal);
  expect(await fixture.db('categories').select('*')).toEqual(before);
});

it('T095/T303: inactive ITIL standards keep their badge and locks; custom rows and standards on custom boards stay editable', async () => {
  const rows = boards.flatMap(board => [
    { tenant, category_id: `${board.board_id}-standard`, category_name: `${board.board_name} standard`,
      board_id: board.board_id, standard_category_id: 'hardware', parent_category: null, is_from_itil_standard: false },
    { tenant, category_id: `${board.board_id}-child`, category_name: `${board.board_name} child`,
      board_id: board.board_id, standard_category_id: 'printer', parent_category: `${board.board_id}-standard`, is_from_itil_standard: true },
    { tenant, category_id: `${board.board_id}-own`, category_name: `${board.board_name} own`,
      board_id: board.board_id, standard_category_id: null, is_from_itil_standard: true, parent_category: null },
  ]);
  await fixture.db('categories').insert(rows);
  render(<CategoriesSettings />);
  for (const category of rows) {
    const row = (await screen.findByText(category.category_name)).closest('tr')!;
    const board = boards.find(board => board.board_id === category.board_id)!;
    await waitFor(() => expect(within(row).getByText(board.board_name)).toBeInTheDocument());
    expect(Boolean(within(row).queryByText(esTickets.settings.categories.standardBadge))).toBe(Boolean(category.standard_category_id));
    for (const action of ['edit', 'delete']) {
      const button = document.getElementById(`${action}-category-${category.category_id}-button`)!;
      if (category.standard_category_id && board.category_type === 'itil') expect(button).toBeDisabled();
      else expect(button).toBeEnabled();
    }
  }
});

it('T096/T303: inactive metadata does not offer inactive or ITIL boards as new-category destinations', async () => {
  render(<CategoriesSettings />);
  const filter = await screen.findByRole('combobox', { name: esTickets.fields.board });
  await waitFor(() => expect(within(filter).getAllByRole('option')).toHaveLength(4)); // empty, all, two active boards
  await userEvent.selectOptions(filter, 'itil');
  expect(document.getElementById('add-category-button')).toBeDisabled();
  await clickId('import-categories-button');
  const importTarget = await screen.findByRole('combobox', { name: esTickets.settings.categories.targetBoardPlaceholder });
  expect(within(importTarget).getAllByRole('option').map(option => option.getAttribute('value'))).toEqual(['', 'custom']);
  await clickId('cancel-import-categories-dialog');
  await clickId('copy-categories-button');
  expect(within(document.getElementById('copy-target-board')!).getAllByRole('option').map(option => option.getAttribute('value')))
    .toEqual(['', 'custom']);
  await clickId('cancel-copy-categories');
  await userEvent.selectOptions(filter, 'all');
  await clickId('add-category-button');
  const destination = within(screen.getByRole('dialog')).getByRole('combobox', { name: esTickets.settings.categories.selectBoard });
  expect(within(destination).getAllByRole('option').map(option => option.getAttribute('value'))).toEqual(['', 'custom']);
});
