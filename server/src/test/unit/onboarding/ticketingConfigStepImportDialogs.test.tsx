/**
 * @vitest-environment jsdom
 *
 * Ticket alga-2026-0003385: the wizard's "Import from Standard" dialogs used to
 * render a bare table header when getAvailableReferenceData returned nothing,
 * so a board that already had every standard status looked broken.
 */
import React from 'react';
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import '@testing-library/jest-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createInstance } from 'i18next';
import { Toaster, toast } from 'react-hot-toast';
import esTickets from '../../../../public/locales/es/features/tickets.json';

import { TicketingConfigStep } from '../../../../../packages/onboarding/src/components/steps/TicketingConfigStep';
import type { WizardData } from '@alga-psa/types';

const interpolate = (template: string, values: Record<string, unknown> = {}) =>
  template.replace(/\{\{\s*(\w+)\s*\}\}/g, (_match, key) => String(values[key] ?? ''));
const spanish = createInstance();

vi.mock('@alga-psa/ui/lib/i18n/client', () => ({
  useOptionalI18n: () => undefined,
  useTranslation: (namespace: string) => ({
    t: (key: string, options?: Record<string, unknown>) =>
      mocks.spanish && namespace === 'features/tickets'
        ? spanish.t(key, options)
        : interpolate(String(options?.defaultValue ?? key), options),
  }),
  useI18n: () => ({
    locale: 'en',
    setLocale: vi.fn(),
  }),
}));

vi.mock('@alga-psa/ui/components/CustomSelect', () => ({
  default: ({ id, options, value, onValueChange, disabled }: any) => <select id={id} value={value}
    disabled={disabled} onChange={event => onValueChange(event.target.value)}>
    <option value="" />
    {options.map((option: any) => <option key={option.value} value={option.value}>{option.label}</option>)}
  </select>,
}));

vi.mock('next-auth/react', () => ({
  useSession: () => ({ data: { user: { id: 'user-1' } }, status: 'authenticated' }),
}));

// Every server action the step imports is mocked: left real they open a tenant
// DB pool whose late rejection outlives the test file.
const mocks = vi.hoisted(() => ({
  getTenantTicketingData: vi.fn(),
  getAvailableReferenceData: vi.fn(),
  importReferenceData: vi.fn(),
  deleteReferenceDataItem: vi.fn(),
  preCheckDeletion: vi.fn(),
  createBoard: vi.fn(),
  spanish: false,
}));

vi.mock('@alga-psa/onboarding/actions', () => ({
  getTenantTicketingData: mocks.getTenantTicketingData,
}));

vi.mock('@alga-psa/reference-data/actions', () => ({
  getAvailableReferenceData: mocks.getAvailableReferenceData,
  importReferenceData: mocks.importReferenceData,
  deleteReferenceDataItem: mocks.deleteReferenceDataItem,
  deletePriority: vi.fn(),
  validatePriorityDeletion: vi.fn(),
  createPriority: vi.fn(),
}));

vi.mock('@alga-psa/tickets/actions/board-actions/boardActions', () => ({
  createBoard: mocks.createBoard,
  updateBoard: vi.fn(),
  deleteBoard: vi.fn(),
}));

vi.mock('@alga-psa/tickets/actions/board-actions/boardTicketStatusActions', () => ({
  createBoardTicketStatus: vi.fn(),
  updateBoardTicketStatus: vi.fn(),
}));

vi.mock('@alga-psa/tickets/actions/ticketCategoryActions', () => ({
  createCategory: vi.fn(),
}));

vi.mock('@alga-psa/auth/lib/preCheckDeletion', () => ({
  preCheckDeletion: mocks.preCheckDeletion,
}));

vi.mock('@alga-psa/ui', async () => ({
  DeleteEntityDialog: (await import('@alga-psa/ui/components/DeleteEntityDialog')).DeleteEntityDialog,
}));

const BOARD = {
  board_id: 'board-1',
  board_name: 'Support',
  is_default: true,
  display_order: 1,
};

const STANDARD_STATUS = {
  standard_status_id: 'std-status-1',
  name: 'In Progress',
  is_closed: false,
  is_default: false,
  display_order: 2,
  item_type: 'ticket' as const,
};

const makeWizardData = (overrides: Partial<WizardData> = {}): WizardData => ({
  firstName: '',
  lastName: '',
  tenantName: '',
  email: '',
  teamMembers: [],
  clientName: '',
  clientEmail: '',
  clientPhone: '',
  clientUrl: '',
  contactName: '',
  contactEmail: '',
  contactRole: '',
  serviceName: '',
  serviceDescription: '',
  servicePrice: '',
  contractLineName: 'hourly',
  currencyCode: 'USD',
  boardName: BOARD.board_name,
  boardId: BOARD.board_id,
  supportEmail: '',
  categories: [],
  priorities: [],
  ...overrides,
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

const renderStep = async (data: WizardData = makeWizardData()) => {
  await act(async () => {
    render(<><Toaster /><TicketingConfigStep data={data} updateData={vi.fn()} /></>);
  });
};

const expandSection = async (name: 'Statuses' | 'Priorities') => {
  await userEvent.click(screen.getByRole('button', { name: new RegExp(name) }));
};

const openImportDialog = async (id: 'import-statuses-button' | 'import-priorities-button') => {
  await userEvent.click(document.getElementById(id) as HTMLElement);
};

beforeEach(async () => {
  mocks.spanish = false;
  await spanish.init({ lng: 'es', resources: { es: { 'features/tickets': esTickets } }, defaultNS: 'features/tickets' });
  mocks.deleteReferenceDataItem.mockReset();
  mocks.preCheckDeletion.mockReset().mockResolvedValue({ canDelete: true, dependencies: [], alternatives: [] });
  mocks.getTenantTicketingData.mockReset().mockResolvedValue({
    success: true,
    data: {
      boards: [BOARD],
      statuses: [
        {
          status_id: 'status-1',
          name: 'Open',
          board_id: BOARD.board_id,
          is_closed: false,
          is_default: true,
          order_number: 1,
        },
      ],
      priorities: [
        { priority_id: 'priority-1', priority_name: 'High', color: '#ff0000', order_number: 1 },
      ],
      categories: [],
    },
  });
  mocks.getAvailableReferenceData.mockReset().mockResolvedValue([]);
  mocks.importReferenceData.mockReset().mockResolvedValue({ success: true });
});

afterEach(() => {
  toast.remove();
  cleanup();
  vi.restoreAllMocks();
});

describe('TicketingConfigStep import dialogs (alga-2026-0003385)', () => {
  it.each([
    ['permission', { permissionError: esTickets.errors.settings.updateDenied }],
    ['action', { actionError: 'This board now uses ITIL categories.' }],
    ['missing board', new Error('The selected board no longer exists')],
    ['ITIL board', new Error('Cannot add categories to a board using ITIL standard categories')],
  ] as const)('T295: displays a %s import refusal, retains selection and allows retry', async (_kind, refusal) => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const category = { id: 'standard-hardware', category_name: 'Hardware', display_order: 1 };
    mocks.getAvailableReferenceData.mockImplementation(async (type: string) => type === 'categories' ? [category] : []);
    if (refusal instanceof Error) mocks.importReferenceData.mockRejectedValueOnce(refusal);
    else mocks.importReferenceData.mockResolvedValueOnce(refusal);
    await renderStep(makeWizardData({ categories: [
      { category_id: 'existing-category', category_name: 'Existing', board_id: BOARD.board_id },
    ] }));
    await userEvent.click(screen.getByRole('button', { name: /Categories/ }));
    await userEvent.click(document.getElementById('import-categories-button')!);
    await userEvent.selectOptions(document.getElementById('import-category-target-select')!, BOARD.board_id);
    await userEvent.click(await waitFor(() => {
      const checkbox = document.getElementById(`select-category-${category.id}-checkbox`);
      expect(checkbox).toBeInTheDocument();
      return checkbox!;
    }));
    await userEvent.click(document.getElementById('confirm-import-categories')!);

    const message = refusal instanceof Error
      ? 'Failed to import categories. Please try again.'
      : 'permissionError' in refusal ? refusal.permissionError : refusal.actionError;
    expect(await screen.findByText(message)).toBeInTheDocument();
    expect(screen.queryByText(/Successfully imported/)).not.toBeInTheDocument();
    expect(document.getElementById(`select-category-${category.id}-checkbox`)).toBeChecked();
    expect(document.getElementById('import-category-target-select')).toHaveValue(BOARD.board_id);
    expect(document.getElementById('confirm-import-categories')).toBeEnabled();
    expect(mocks.importReferenceData).toHaveBeenLastCalledWith('categories', [category.id], { board_id: BOARD.board_id });

    mocks.importReferenceData.mockResolvedValueOnce({
      imported: [{ category_id: 'hardware', category_name: 'Hardware', board_id: BOARD.board_id }], skipped: [],
    });
    await userEvent.click(document.getElementById('confirm-import-categories')!);
    await waitFor(() => expect(document.getElementById('confirm-import-categories')).not.toBeInTheDocument());
    expect(mocks.importReferenceData).toHaveBeenCalledTimes(2);
    expect(mocks.importReferenceData).toHaveBeenLastCalledWith('categories', [category.id], { board_id: BOARD.board_id });
    await userEvent.click(document.getElementById('import-categories-button')!);
    expect(await screen.findByText('Successfully imported 1 category.')).toBeInTheDocument();
    expect(document.getElementById(`select-category-${category.id}-checkbox`)).not.toBeChecked();

    // A later failed attempt must not keep the previous success panel visible.
    mocks.importReferenceData.mockRejectedValueOnce(new Error('The selected board no longer exists'));
    await userEvent.click(document.getElementById(`select-category-${category.id}-checkbox`)!);
    await userEvent.click(document.getElementById('confirm-import-categories')!);
    expect(await screen.findAllByText('Failed to import categories. Please try again.')).not.toHaveLength(0);
    expect(screen.queryByText(/Successfully imported/)).not.toBeInTheDocument();
    expect(document.getElementById(`select-category-${category.id}-checkbox`)).toBeChecked();
  });

  it('T293: renders a standard subcategory deletion refusal in Spanish in the real dialog', async () => {
    mocks.spanish = true;
    const english = 'Standard ITIL category cannot be deleted while its board uses the standard ITIL categories.';
    mocks.deleteReferenceDataItem.mockResolvedValue({
      success: false, canDelete: false, code: 'VALIDATION_FAILED', message: english,
      messageKey: 'features/tickets:errors.category.standardLocked', dependencies: [], alternatives: [],
    });
    await renderStep(makeWizardData({ categories: [
      { category_id: 'parent', category_name: 'Hardware', standard_category_id: 'hardware', board_id: 'board-1', parent_category: null },
      { category_id: 'child', category_name: 'Printer', standard_category_id: 'printer', board_id: 'board-1', parent_category: 'parent' },
    ] }));
    await userEvent.click(screen.getByRole('button', { name: /Categories/ }));
    await userEvent.click(document.getElementById('remove-category-child-button')!);
    await userEvent.click(await screen.findByRole('button', { name: 'Delete', exact: true }));
    expect(mocks.deleteReferenceDataItem).toHaveBeenCalledWith('categories', 'child');
    expect(await screen.findByText(esTickets.errors.category.standardLocked)).toBeInTheDocument();
    expect(screen.queryByText(english)).not.toBeInTheDocument();
    expect(within(screen.getByRole('dialog')).queryByRole('button', { name: 'Delete', exact: true })).not.toBeInTheDocument();
  });

  it('T298: translates a permission revoked after successful deletion preflight', async () => {
    mocks.spanish = true;
    const english = 'Permission denied: Cannot delete ticket settings';
    mocks.deleteReferenceDataItem.mockResolvedValue({
      success: false, canDelete: false, code: 'PERMISSION_DENIED', message: english,
      messageKey: 'features/tickets:errors.category.deleteDenied', dependencies: [], alternatives: [],
    });
    await renderStep(makeWizardData({ categories: [
      { category_id: 'custom', category_name: 'Hardware', board_id: 'board-1', parent_category: null },
    ] }));
    await userEvent.click(screen.getByRole('button', { name: /Categories/ }));
    await userEvent.click(document.getElementById('remove-category-custom-button')!);
    await userEvent.click(await screen.findByRole('button', { name: 'Delete', exact: true }));
    expect(mocks.preCheckDeletion).toHaveBeenCalled();
    expect(mocks.deleteReferenceDataItem).toHaveBeenCalledWith('categories', 'custom');
    expect(await screen.findByText(esTickets.errors.category.deleteDenied)).toBeInTheDocument();
    expect(screen.queryByText(english)).not.toBeInTheDocument();
    expect(within(screen.getByRole('dialog')).queryByRole('button', { name: 'Delete', exact: true })).not.toBeInTheDocument();
  });

  it('T252: shows standard parents and children once across boards, with the displayed count', async () => {
    const categories = ['board-b', 'board-a'].flatMap(board_id => [
      { category_id: `${board_id}-hardware`, category_name: 'Hardware', board_id,
        standard_category_id: 'standard-hardware', parent_category: null, display_order: 1 },
      { category_id: `${board_id}-printer`, category_name: 'Printer', board_id,
        standard_category_id: 'standard-printer', parent_category: `${board_id}-hardware`, display_order: 1 },
      { category_id: `${board_id}-network`, category_name: 'Network', board_id,
        standard_category_id: 'standard-network', parent_category: null, display_order: 2 },
    ]);
    const originalCategories = structuredClone(categories);
    await renderStep(makeWizardData({ categories }));
    await userEvent.click(screen.getByRole('button', { name: /Categories/ }));

    const table = within(screen.getByRole('table'));
    expect(table.getAllByText('Hardware')).toHaveLength(1);
    expect(table.getAllByText('Network')).toHaveLength(1);
    expect(table.getAllByText('Printer')).toHaveLength(1);
    expect(table.getAllByRole('row')).toHaveLength(4); // header plus three categories
    expect(screen.getByText('Current categories (3 total)')).toBeInTheDocument();
    expect(categories).toEqual(originalCategories); // the wizard still owns every board's copy
  });

  it('T252: keeps same-named custom rows separate, including a legacy ITIL flag without a standard link', async () => {
    const categories = ['board-a', 'board-b'].flatMap(board_id => [
      { category_id: `${board_id}-standard`, category_name: 'Hardware', board_id,
        standard_category_id: 'standard-hardware', parent_category: null, display_order: 1 },
      { category_id: `${board_id}-custom`, category_name: 'Hardware', board_id,
        standard_category_id: null, is_from_itil_standard: true, parent_category: null, display_order: 2 },
    ]);
    await renderStep(makeWizardData({ categories: [...categories, categories[0]] }));
    await userEvent.click(screen.getByRole('button', { name: /Categories/ }));

    expect(within(screen.getByRole('table')).getAllByText('Hardware')).toHaveLength(3);
    expect(screen.getByText('Current categories (3 total)')).toBeInTheDocument();
    for (const board of ['board-a', 'board-b']) {
      expect(document.getElementById(`remove-category-${board}-custom-button`)).toBeInTheDocument();
    }
  });

  it('T252: keeps children visible when their parent representative belongs to another board', async () => {
    const categories = [
      { category_id: 'parent-b', category_name: 'Hardware', board_id: 'board-b',
        standard_category_id: 'standard-hardware', parent_category: null, display_order: 1 },
      { category_id: 'child-b', category_name: 'Printer', board_id: 'board-b',
        standard_category_id: 'standard-printer', parent_category: 'parent-b', display_order: 1 },
      { category_id: 'parent-a', category_name: 'Hardware', board_id: 'board-a',
        standard_category_id: 'standard-hardware', parent_category: null, display_order: 1 },
    ];
    await renderStep(makeWizardData({ categories }));
    await userEvent.click(screen.getByRole('button', { name: /Categories/ }));

    const rows = within(screen.getByRole('table')).getAllByRole('row');
    expect(rows).toHaveLength(3);
    expect(rows[1]).toHaveTextContent('Hardware');
    expect(rows[2]).toHaveTextContent('Printer');
    expect(screen.getByText('Current categories (2 total)')).toBeInTheDocument();
    expect(categories[1].parent_category).toBe('parent-b');
  });

  it('offers only custom boards as category import destinations', async () => {
    const data = await mocks.getTenantTicketingData();
    data.data.boards.push({ ...BOARD, board_id: 'itil-board', board_name: 'ITIL Desk', category_type: 'itil' });
    mocks.getTenantTicketingData.mockResolvedValue(data);
    await renderStep();
    await userEvent.click(screen.getByRole('button', { name: /Categories/ }));
    await userEvent.click(document.getElementById('import-categories-button')!);
    await userEvent.click(document.getElementById('import-category-target-select')!);
    expect(screen.getByRole('option', { name: BOARD.board_name })).toBeInTheDocument();
    expect(screen.queryByRole('option', { name: 'ITIL Desk' })).not.toBeInTheDocument();
  });

  it('shows loading, not the empty message, while the statuses fetch is pending', async () => {
    const pending = deferred<unknown[]>();
    mocks.getAvailableReferenceData.mockImplementation((type: string) =>
      type === 'statuses' ? pending.promise : Promise.resolve([])
    );

    await renderStep();
    await expandSection('Statuses');
    await openImportDialog('import-statuses-button');

    expect(screen.getByText('Loading available items...')).toBeInTheDocument();
    expect(
      screen.queryByText('This board already has all the standard statuses.')
    ).not.toBeInTheDocument();

    await act(async () => {
      pending.resolve([]);
    });

    await waitFor(() => {
      expect(
        screen.getByText('This board already has all the standard statuses.')
      ).toBeInTheDocument();
    });
    expect(screen.queryByText('Loading available items...')).not.toBeInTheDocument();
  });

  it('tells the user the board already has every standard status and offers no Import', async () => {
    await renderStep();
    await expandSection('Statuses');
    await openImportDialog('import-statuses-button');

    await waitFor(() => {
      expect(document.getElementById('import-statuses-empty-state')).toBeInTheDocument();
    });
    expect(document.getElementById('import-statuses-empty-state')).toHaveTextContent(
      'This board already has all the standard statuses.'
    );

    // No Import button at all (not even a disabled one), Cancel still available.
    expect(document.getElementById('confirm-import-statuses')).toBeNull();
    expect(document.getElementById('cancel-import-statuses')).toBeInTheDocument();
    expect(document.getElementById('select-all-statuses-checkbox')).toBeNull();
  });

  it('tells the user all standard priorities are imported', async () => {
    await renderStep();
    await expandSection('Priorities');
    await openImportDialog('import-priorities-button');

    await waitFor(() => {
      expect(document.getElementById('import-priorities-empty-state')).toBeInTheDocument();
    });
    expect(document.getElementById('import-priorities-empty-state')).toHaveTextContent(
      'All standard priorities are already imported.'
    );
    expect(document.getElementById('confirm-import-priorities')).toBeNull();
    expect(document.getElementById('cancel-import-priorities')).toBeInTheDocument();
  });

  it('does not strand the loading line when the fetch fails', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    mocks.getAvailableReferenceData.mockRejectedValue(new Error('boom'));

    await renderStep();
    await expandSection('Statuses');
    await openImportDialog('import-statuses-button');

    await waitFor(() => {
      expect(screen.queryByText('Loading available items...')).not.toBeInTheDocument();
    });
    expect(document.getElementById('import-statuses-empty-state')).toBeInTheDocument();
    consoleError.mockRestore();
  });

  it('still renders the table and an enabled Import when standards remain', async () => {
    mocks.getAvailableReferenceData.mockImplementation((type: string) =>
      Promise.resolve(type === 'statuses' ? [STANDARD_STATUS] : [])
    );

    await renderStep();
    await expandSection('Statuses');
    await openImportDialog('import-statuses-button');

    await waitFor(() => {
      expect(
        document.getElementById(`select-status-${STANDARD_STATUS.standard_status_id}-checkbox`)
      ).toBeInTheDocument();
    });
    expect(screen.getByText(STANDARD_STATUS.name)).toBeInTheDocument();
    expect(
      screen.queryByText('This board already has all the standard statuses.')
    ).not.toBeInTheDocument();

    const importButton = document.getElementById('confirm-import-statuses') as HTMLButtonElement;
    expect(importButton).toBeDisabled();

    await userEvent.click(
      document.getElementById(
        `select-status-${STANDARD_STATUS.standard_status_id}-checkbox`
      ) as HTMLElement
    );

    await waitFor(() => expect(importButton).not.toBeDisabled());
  });
});

it('shows the priority-name collision from a skipped board in the alert and keeps the dialog open', async () => {
  const collision = 'Cannot add the ITIL priority ‘Critical’: a priority of this tenant already uses that name. Rename ‘Critical’ and try again.';
  const board = { id: 'standard-itil', board_name: 'ITIL Desk', description: '', display_order: 2, category_type: 'itil', priority_type: 'itil' };
  mocks.getAvailableReferenceData.mockImplementation(async (type: string) => type === 'boards' ? [board] : []);
  mocks.importReferenceData.mockResolvedValueOnce({ imported: [], skipped: [{ name: board.board_name, reason: collision }] });
  await renderStep();
  if (!document.getElementById('import-boards-button')) await userEvent.click(screen.getByRole('button', { name: /Boards/ }));
  await userEvent.click(document.getElementById('import-boards-button')!);
  await userEvent.click(await waitFor(() => {
    const checkbox = document.getElementById(`select-board-${board.id}-checkbox`);
    expect(checkbox).toBeInTheDocument();
    return checkbox!;
  }));
  await userEvent.click(document.getElementById('confirm-import-boards')!);

  const alert = await waitFor(() => {
    const el = document.getElementById('import-boards-skipped-alert');
    expect(el).toBeInTheDocument();
    return el!;
  });
  expect(alert).toHaveTextContent('ITIL Desk');
  expect(alert).toHaveTextContent(collision);
  expect(document.getElementById('import-boards-success-banner')).not.toBeInTheDocument();
  // The dialog stays open, with the selection retained for a retry after renaming.
  expect(document.getElementById('confirm-import-boards')).toBeInTheDocument();
  expect(document.getElementById(`select-board-${board.id}-checkbox`)).toBeChecked();
});

it.each([['', 2], ['7', 7]])('a new board whose order is left as "%s" is saved with order %i', async (typed, saved) => {
  mocks.createBoard.mockReset().mockImplementation(async (board: object) => ({ ...board, board_id: 'board-2' }));
  await renderStep();
  if (!document.getElementById('add-board-button')) await userEvent.click(screen.getByRole('button', { name: /Boards/ }));
  await userEvent.click(document.getElementById('add-board-button')!);
  await userEvent.type(document.getElementById('new-board-name')!, 'Projects');
  const order = document.getElementById('new-board-order')!;
  await userEvent.type(order, '3');
  await userEvent.clear(order);
  expect(order).toHaveValue('');
  if (typed) await userEvent.type(order, typed);
  await userEvent.tab();
  expect(order).toHaveValue(typed);
  await userEvent.click(document.getElementById('save-add-board-form')!);
  await waitFor(() => expect(mocks.createBoard).toHaveBeenCalledWith(expect.objectContaining({ display_order: saved })));
});
