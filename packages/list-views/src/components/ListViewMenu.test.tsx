// @vitest-environment jsdom
import React from 'react';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ListColumnCatalog, ListViewSummary } from '@alga-psa/types';

vi.mock('@alga-psa/ui/lib/i18n/client', () => ({
  useTranslation: () => ({
    t: (key: string, options?: string | Record<string, unknown>) => {
      if (typeof options === 'string') return options;
      const template = String(options?.defaultValue ?? key);
      return template.replace(/\{\{(\w+)\}\}/g, (_match, name: string) => String(options?.[name] ?? ''));
    },
  }),
}));
vi.mock('react-hot-toast', () => ({ toast: Object.assign(vi.fn(), { error: vi.fn(), success: vi.fn() }) }));

import { toast } from 'react-hot-toast';
import { ListViewMenu, type ListViewMenuProps } from './ListViewMenu';
import { useListColumns, type ListColumnsController } from '../hooks/useListColumns';
import type { ListViewsController } from '../hooks/useListViews';

function summary(id: string, name: string, extra: Partial<ListViewSummary> = {}): ListViewSummary {
  return {
    view_id: id,
    list_key: 'tickets',
    name,
    visibility: 'private',
    owner_user_id: 'me',
    owner_name: 'Me Myself',
    settings: {},
    schema_version: 1,
    created_at: '2026-09-22T00:00:00.000Z',
    updated_at: '2026-09-22T00:00:00.000Z',
    isOwner: true,
    canEdit: true,
    isMyDefault: false,
    ...extra,
  };
}

const MINE = summary('a1', 'My overdue P1s', { isMyDefault: true });
const SHARED_OTHER = summary('b1', 'Triage queue', {
  visibility: 'shared',
  isOwner: false,
  canEdit: false,
  owner_user_id: 'dana',
  owner_name: 'Dana Scully',
});

function controller(overrides: Partial<ListViewsController> = {}): ListViewsController {
  return {
    isLoading: false,
    views: [MINE, SHARED_OTHER],
    myViews: [MINE],
    sharedViews: [SHARED_OTHER],
    activeView: null,
    defaultViewId: MINE.view_id,
    canShare: false,
    isChanged: false,
    canSaveMigratedSettings: false,
    isSaving: false,
    currentSearch: '',
    keeps: { columns: false, density: false },
    applyView: vi.fn(),
    discardChanges: vi.fn(),
    saveChanges: vi.fn(async () => true),
    saveAsNew: vi.fn(async () => true),
    updateView: vi.fn(async () => true),
    deleteView: vi.fn(async () => true),
    setDefault: vi.fn(async () => true),
    linkFor: (id: string) => `http://localhost/msp/tickets?view=${id}`,
    ...overrides,
  };
}

const openMenu = () => fireEvent.click(document.getElementById('tickets-view-picker-trigger')!);
const byId = (id: string) => document.getElementById(id) as HTMLButtonElement | null;
const automation = (part: string) => document.querySelector(`[data-automation-id="tickets-view-picker-${part}"]`);
const dot = () => automation('dirty-dot');

describe('ListViewMenu', () => {
  it('shows "Default view" on the trigger when no view is applied, and the view name when one is', () => {
    const { rerender } = render(<ListViewMenu id="tickets-view-picker" controller={controller()} />);
    expect(byId('tickets-view-picker-trigger')?.textContent).toContain('Default view');

    rerender(<ListViewMenu id="tickets-view-picker" controller={controller({ activeView: MINE, isChanged: true })} />);
    expect(byId('tickets-view-picker-trigger')?.textContent).toContain('My overdue P1s');
  });

  it('lists my views and shared views, with the owner under shared rows and "My start view" under mine', () => {
    render(<ListViewMenu id="tickets-view-picker" controller={controller()} />);
    openMenu();

    const mine = document.querySelector('[data-automation-id="tickets-view-picker-mine-section"]')!;
    const shared = document.querySelector('[data-automation-id="tickets-view-picker-shared-section"]')!;
    expect(mine.textContent).toContain('My overdue P1s');
    expect(mine.textContent).toContain('My start view');
    expect(shared.textContent).toContain('Triage queue');
    expect(shared.textContent).toContain('Dana Scully');
  });

  it('hides manage and delete on views the user cannot edit', () => {
    render(<ListViewMenu id="tickets-view-picker" controller={controller()} />);
    openMenu();

    const sharedRow = document.querySelector('[data-view-id="b1"][data-automation-id="tickets-view-picker-shared-row"]')!;
    expect(sharedRow.querySelector('#tickets-view-picker-manage-view-button')).toBeNull();
    expect(sharedRow.querySelector('#tickets-view-picker-delete-view-button')).toBeNull();
    const mineRow = document.querySelector('[data-view-id="a1"][data-automation-id="tickets-view-picker-mine-row"]')!;
    expect(mineRow.querySelector('#tickets-view-picker-manage-view-button')).not.toBeNull();
  });

  it('offers saving and discarding only when there is something to save or discard', () => {
    const { rerender } = render(<ListViewMenu id="tickets-view-picker" controller={controller({ activeView: MINE })} />);
    openMenu();
    expect(byId('tickets-view-picker-save-changes-button')).toBeNull();
    expect(byId('tickets-view-picker-discard-changes-button')).toBeNull();
    expect(byId('tickets-view-picker-save-as-new-button')).not.toBeNull();

    // A view of someone else can be left as it was, but not saved.
    rerender(<ListViewMenu id="tickets-view-picker" controller={controller({ activeView: SHARED_OTHER, isChanged: true })} />);
    expect(byId('tickets-view-picker-save-changes-button')).toBeNull();
    expect(byId('tickets-view-picker-discard-changes-button')).not.toBeNull();

    const ctrl = controller({ activeView: MINE, isChanged: true });
    rerender(<ListViewMenu id="tickets-view-picker" controller={ctrl} />);
    const save = byId('tickets-view-picker-save-changes-button')!;
    expect(save.textContent).toContain('Save changes to "My overdue P1s"');
    fireEvent.click(save);
    expect(ctrl.saveChanges).toHaveBeenCalled();
  });

  it('offers to save a migration without showing an edit or offering discard', () => {
    const ctrl = controller({ activeView: MINE, canSaveMigratedSettings: true });
    render(<ListViewMenu id="tickets-view-picker" controller={ctrl} />);
    expect(dot()).toBeNull();
    openMenu();

    expect(automation('changed-note')).toBeNull();
    expect(byId('tickets-view-picker-discard-changes-button')).toBeNull();
    fireEvent.click(byId('tickets-view-picker-save-changes-button')!);
    expect(ctrl.saveChanges).toHaveBeenCalledOnce();
  });

  it('marks a change before the name, with a view and without one, and says what changed', () => {
    const { rerender } = render(<ListViewMenu id="tickets-view-picker" controller={controller()} />);
    expect(dot()).toBeNull();

    rerender(<ListViewMenu id="tickets-view-picker" controller={controller({ isChanged: true })} />);
    expect(dot()!.nextElementSibling?.textContent).toBe('Default view');
    expect(byId('tickets-view-picker-trigger')?.title).toBe('Changed from the default view');

    rerender(<ListViewMenu id="tickets-view-picker" controller={controller({ activeView: MINE, isChanged: true })} />);
    expect(dot()!.nextElementSibling?.textContent).toBe('My overdue P1s');
    openMenu();
    expect(automation('changed-note')?.textContent).toBe('Changed since this view was saved');
  });

  it('sets and clears the start view, copies the link, and deletes after a question', async () => {
    const ctrl = controller({ myViews: [MINE, summary('a2', 'Unassigned')] });
    const writeText = vi.fn(async () => undefined);
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
    render(<ListViewMenu id="tickets-view-picker" controller={ctrl} />);
    openMenu();
    const action = (viewId: string, name: string) =>
      within(document.querySelector(`li[data-view-id="${viewId}"]`) as HTMLElement).getByLabelText(name);

    fireEvent.click(action('a2', 'Set as my start view'));
    expect(ctrl.setDefault).toHaveBeenLastCalledWith('a2');
    fireEvent.click(action('a1', 'Stop using as my start view'));
    expect(ctrl.setDefault).toHaveBeenLastCalledWith(null);

    fireEvent.click(action('a2', 'Copy link'));
    expect(writeText).toHaveBeenCalledWith('http://localhost/msp/tickets?view=a2');
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Link copied'));

    fireEvent.click(action('a2', 'Delete'));
    expect(ctrl.deleteView).not.toHaveBeenCalled();
    const dialog = await screen.findByRole('alertdialog').catch(() => screen.getByRole('dialog'));
    expect(dialog.textContent).toContain('Delete "Unassigned"?');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Delete' }));
    await waitFor(() => expect(ctrl.deleteView).toHaveBeenCalledWith('a2'));
  });

  it('gets a search box for a section with more than eight views', () => {
    const many = Array.from({ length: 9 }, (_, index) => summary(`v${index}`, `View ${index}`));
    render(<ListViewMenu id="tickets-view-picker" controller={controller({ myViews: many })} />);
    openMenu();
    expect(byId('tickets-view-picker-shared-search-input')).toBeNull();
    fireEvent.change(byId('tickets-view-picker-mine-search-input')!, { target: { value: 'view 7' } });
    expect(Array.from(document.querySelectorAll('[data-automation-id="tickets-view-picker-mine-row"]'), (row) => row.textContent)).toEqual(['View 7']);
  });

  it('applies a view, or the baseline, from the list', () => {
    const ctrl = controller();
    render(<ListViewMenu id="tickets-view-picker" controller={ctrl} />);
    openMenu();
    fireEvent.click(document.querySelector('#tickets-view-picker-apply-shared-view-button[data-view-id="b1"]')!);
    expect(ctrl.applyView).toHaveBeenCalledWith('b1');

    openMenu();
    fireEvent.click(byId('tickets-view-picker-apply-default-view-button')!);
    expect(ctrl.applyView).toHaveBeenCalledWith(null);
  });

  const openDialog = async (button = 'save-as-new') => {
    if (!byId('tickets-view-picker-content')) openMenu();
    fireEvent.click(byId(`tickets-view-picker-${button}-button`)!);
    await screen.findByRole('dialog', { name: /view$/ });
  };

  it.each([
    ['save-as-new', ''],
    ['manage-view', 'My overdue P1s'],
  ])('keeps the focus in the dialog that %s opens, and gives it back to the button', async (button, name) => {
    const user = userEvent.setup();
    const ctrl = controller();
    render(<ListViewMenu id="tickets-view-picker" controller={ctrl} />);
    act(() => byId('tickets-view-picker-trigger')!.focus());
    await user.keyboard('{Enter}');
    act(() => byId(`tickets-view-picker-${button}-button`)!.focus());
    await user.keyboard('{Enter}');

    await screen.findByRole('dialog', { name: button === 'manage-view' ? 'Manage view' : 'Save as new view' });
    // The panel hands its focus back a moment after it closes.
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 50)); });
    expect(document.activeElement?.id).toBe('tickets-view-picker-name-input');

    await user.keyboard('{End} 2{Control>}{Enter}{/Control}');
    const saved = { name: `${name} 2`.trim(), visibility: 'private' };
    if (button === 'manage-view') expect(ctrl.updateView).toHaveBeenCalledWith('a1', saved);
    else expect(ctrl.saveAsNew).toHaveBeenCalledWith(saved);
    await waitFor(() => expect(document.activeElement?.id).toBe('tickets-view-picker-trigger'));
  });

  it('disables the Shared option in the save dialog without share permission', async () => {
    render(<ListViewMenu id="tickets-view-picker" controller={controller({ canShare: false })} />);
    await openDialog();

    const shared = screen.getByDisplayValue('shared') as HTMLInputElement;
    expect(shared.disabled).toBe(true);
    expect(screen.getByText('You do not have permission to share views.')).toBeTruthy();
  });

  it('allows choosing Shared in the save dialog with share permission', async () => {
    const ctrl = controller({ canShare: true });
    render(<ListViewMenu id="tickets-view-picker" controller={ctrl} />);
    await openDialog();

    const shared = screen.getByDisplayValue('shared') as HTMLInputElement;
    expect(shared.disabled).toBe(false);
  });

  const keptParts = () => Array.from(
    document.querySelectorAll('#tickets-view-picker-keeps-summary li'),
    (item) => item.textContent,
  );
  const ALWAYS_KEPT = ['Filters', 'Sort order', 'Page size', 'Column widths'];

  it('lists what a view keeps in the save dialog, naming columns and density only when the list keeps them', async () => {
    const { unmount } = render(<ListViewMenu id="tickets-view-picker" controller={controller()} />);
    await openDialog();
    expect(keptParts()).toEqual(ALWAYS_KEPT);
    unmount();

    render(<ListViewMenu id="tickets-view-picker" controller={controller({ keeps: { columns: true, density: true } })} />);
    await openDialog();
    expect(keptParts()).toEqual([...ALWAYS_KEPT, 'Columns shown and their order', 'Row density']);
  });

  it('says that a typed search is not saved, in the popover and the save dialog', async () => {
    const note = () => document.querySelector('[data-automation-id="tickets-view-picker-search-not-saved-note"]');
    const { unmount } = render(<ListViewMenu id="tickets-view-picker" controller={controller({ currentSearch: 'mict' })} />);
    openMenu();
    expect(note()).not.toBeNull();
    await openDialog();
    expect(byId('tickets-view-picker-search-not-saved-alert')?.textContent).toContain('"mict" is not saved');
    unmount();

    render(<ListViewMenu id="tickets-view-picker" controller={controller()} />);
    openMenu();
    expect(note()).toBeNull();
    await openDialog();
    expect(byId('tickets-view-picker-search-not-saved-alert')).toBeNull();
  });

  it('shows what is kept, without the search alert, when managing a view', async () => {
    render(<ListViewMenu id="tickets-view-picker" controller={controller({ currentSearch: 'mict' })} />);
    await openDialog('manage-view');
    expect(keptParts()).toEqual(ALWAYS_KEPT);
    expect(byId('tickets-view-picker-search-not-saved-alert')).toBeNull();
  });
});

const CATALOG: ListColumnCatalog = {
  namespace: 'features/tickets',
  columns: [
    { id: 'checkbox', labelKey: '', label: '', fixed: 'first' },
    { id: 'title', labelKey: 'title', label: 'Title', required: true },
    { id: 'status', labelKey: 'status', label: 'Status' },
    { id: 'due_date', labelKey: 'due', label: 'Due date' },
    { id: 'client', labelKey: 'client', label: 'Client' },
    { id: 'created', labelKey: 'created', label: 'Created', hiddenByDefault: true },
    { id: 'actions', labelKey: '', label: '', fixed: 'last' },
  ],
};

describe('the columns, density and defaults in ListViewMenu', () => {
  let columns: ListColumnsController;
  function List(props: Partial<ListViewMenuProps>) {
    columns = useListColumns(CATALOG);
    return <ListViewMenu id="tickets-view-picker" controller={controller()} columns={columns} {...props} />;
  }
  const listed = (part: 'shown' | 'hidden') =>
    Array.from(automation(`columns-${part}`)?.querySelectorAll('li') ?? [], (row) => row.getAttribute('data-column-id'));
  const order = () => columns.value.columnOrder;

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('lists the shown and the hidden columns, and leaves out the checkbox and the row menu', () => {
    render(<List />);
    openMenu();
    expect(listed('shown')).toEqual(['title', 'status', 'due_date', 'client']);
    expect(listed('hidden')).toEqual(['created']);
  });

  it('moves the column that names the record, but never hides it', async () => {
    const user = userEvent.setup();
    render(<List />);
    openMenu();
    const checkbox = document.getElementById('tickets-view-picker-column-title') as HTMLInputElement;
    expect([checkbox.checked, checkbox.disabled]).toEqual([true, true]);
    expect(document.querySelector('[data-column-id="title"]')?.textContent).toContain('Always shown');

    act(() => byId('tickets-view-picker-column-title-move')!.focus());
    await user.keyboard('{ArrowDown}');
    expect(order()).toEqual(['checkbox', 'status', 'title', 'due_date', 'client', 'actions']);
  });

  it('hides and shows a column by click and by Space, and keeps the focus on it', async () => {
    const user = userEvent.setup();
    render(<List />);
    openMenu();

    await user.click(screen.getByLabelText('Status'));
    expect(columns.value.columnVisibility.status).toBe(false);
    expect(listed('hidden')).toEqual(['status', 'created']);
    expect(document.activeElement).toBe(byId('tickets-view-picker-column-status'));

    act(() => screen.getByLabelText('Created').focus());
    await user.keyboard(' ');
    expect(listed('shown')).toEqual(['title', 'due_date', 'client', 'created']);
    expect(document.activeElement).toBe(byId('tickets-view-picker-column-created'));
  });

  it('moves a column with the arrow keys, says where it is, and stops at the ends', async () => {
    const user = userEvent.setup();
    render(<List />);
    openMenu();
    const handle = () => screen.getByLabelText('Move Due date: drag, or use the up and down arrow keys');

    act(() => handle().focus());
    await user.keyboard('{ArrowUp}');
    expect(order()).toEqual(['checkbox', 'title', 'due_date', 'status', 'client', 'actions']);
    expect(document.activeElement).toBe(handle());
    expect(document.querySelector('[aria-live="polite"].sr-only')?.textContent).toBe('Due date, position 2 of 4');

    await user.keyboard('{ArrowUp}{ArrowUp}');
    expect(order()).toEqual(['checkbox', 'due_date', 'title', 'status', 'client', 'actions']);
    await user.keyboard('{ArrowDown}{ArrowDown}{ArrowDown}{ArrowDown}');
    expect(order()).toEqual(['checkbox', 'title', 'status', 'client', 'due_date', 'actions']);
  });

  it('moves a column by dragging its handle', async () => {
    vi.stubGlobal('PointerEvent', class extends MouseEvent { isPrimary = true; });
    // jsdom has no layout: every row is 32 px high, in the order it stands in.
    vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
      const row = this.closest('li[data-column-id]');
      const top = row ? Array.from(row.parentElement!.children).indexOf(row) * 32 : 0;
      return { x: 0, y: top, top, left: 0, width: 200, height: 32, bottom: top + 32, right: 200, toJSON: () => ({}) };
    });
    render(<List />);
    openMenu();

    const handle = byId('tickets-view-picker-column-status-move')!;
    const at = (clientY: number) => ({ clientX: 10, clientY, button: 0 });
    fireEvent.pointerDown(handle, at(48));
    for (const y of [60, 90, 112]) {
      await act(async () => { fireEvent.pointerMove(document, at(y)); });
    }
    await act(async () => { fireEvent.pointerUp(document, at(112)); });
    await waitFor(() => expect(order()).toEqual(['checkbox', 'title', 'due_date', 'client', 'status', 'actions']));
    // dnd-kit swallows clicks for 50 ms after a drag, those of the next test too.
    await new Promise((resolve) => setTimeout(resolve, 60));
  });

  it('has density in words only for a list that has it', () => {
    const { unmount } = render(<List />);
    openMenu();
    expect(screen.queryByRole('group', { name: 'Density' })).toBeNull();
    unmount();

    const onChange = vi.fn();
    render(<List density={{ value: 50, onChange, step: 10 }} />);
    openMenu();
    fireEvent.click(byId('tickets-view-picker-density-increase')!);
    expect(within(screen.getByRole('group', { name: 'Density' })).getAllByRole('button').length).toBeGreaterThan(1);
    expect(onChange).toHaveBeenCalledWith(60);
  });

  it('holds the views only for a list without a choice of columns', () => {
    render(<List columns={undefined} />);
    openMenu();
    expect(automation('mine-section')).not.toBeNull();
    expect(screen.queryByText('Columns')).toBeNull();
  });

  it('holds only how the view looks for a view without saved views', async () => {
    const user = userEvent.setup();
    const look = {
      density: { label: 'Column width', value: 50, onChange: vi.fn(), step: 10 },
      scale: { label: 'Scale', value: 'week', onChange: vi.fn(), options: [{ value: 'day', label: 'Day' }, { value: 'week', label: 'Week' }] },
      display: [{ id: 'pin-header', label: 'Pin header', hint: 'It stays in sight', checked: false, onChange: vi.fn() }],
    };
    render(<ListViewMenu id="project-view-menu" {...look} />);
    expect(byId('project-view-menu-trigger')?.textContent).toBe('View');
    fireEvent.click(byId('project-view-menu-trigger')!);

    const panel = byId('project-view-menu-content')!;
    expect(panel.textContent).not.toMatch(/Default view|My views|Save as new view|Columns/);
    expect(within(panel).getByText('Display')).toBeTruthy();

    fireEvent.click(byId('project-view-menu-density-increase')!);
    expect(look.density.onChange).toHaveBeenCalledWith(60);
    expect(screen.getByRole('group', { name: 'Column width' })).toBeTruthy();
    fireEvent.click(within(screen.getByRole('group', { name: 'Scale' })).getByText('Day'));
    expect(look.scale.onChange).toHaveBeenCalledWith('day');

    act(() => screen.getByLabelText('Pin header').focus());
    await user.keyboard(' ');
    expect(look.display[0].onChange).toHaveBeenCalledWith(true);
    expect(screen.getByLabelText('Pin header').getAttribute('aria-describedby')).toBe('project-view-menu-pin-header-help');
  });

  it('puts display beside the columns without saved views, and marks a hidden column', () => {
    const onChange = vi.fn();
    render(
      <ListViewMenu
        id="tickets-view-picker"
        display={[{ id: 'pin-header', label: 'Pin header', checked: false, onChange: vi.fn() }]}
        columns={{
          catalog: {
            namespace: 'common',
            fixedOrder: true,
            columns: [
              { id: 'todo', labelKey: '', label: 'To do', color: '#123456' },
              { id: 'done', labelKey: '', label: 'Done' },
            ],
          },
          value: { columnVisibility: { todo: true, done: false }, columnOrder: ['todo', 'done'] },
          onChange,
        }}
      />,
    );
    expect(dot()).not.toBeNull();
    expect(byId('tickets-view-picker-trigger')?.title).toBe('Some columns are hidden');
    openMenu();
    const text = byId('tickets-view-picker-content')!.textContent!;
    expect(text.indexOf('Display')).toBeLessThan(text.indexOf('Columns'));
    expect(text.match(/Display/g)).toHaveLength(1);
    expect(document.querySelector('[id$="-move"]')).toBeNull();
    fireEvent.click(screen.getByLabelText('Done'));
    expect(onChange).toHaveBeenCalledWith({ columnVisibility: { todo: true, done: true }, columnOrder: ['todo', 'done'] });
  });

  it('puts display options under the columns of a list that has both', () => {
    render(<List display={[{ id: 'totals', label: 'Totals row', checked: true, onChange: vi.fn() }]} />);
    openMenu();
    const text = byId('tickets-view-picker-content')!.textContent!;
    expect(text.indexOf('Columns')).toBeLessThan(text.indexOf('Display'));
    expect((screen.getByLabelText('Totals row') as HTMLInputElement).checked).toBe(true);
  });

  it('says whose default applies, and offers changing it only to those who may', () => {
    const { rerender } = render(<List />);
    openMenu();
    expect(automation('default-source')).toBeNull();

    rerender(<List defaults={{ source: 'everyone' }} />);
    expect(automation('default-source')?.textContent).toBe('Default for everyone');
    expect(byId('tickets-view-picker-save-default')).toBeNull();

    const manage = { scope: 'board' as const, canReset: false, isSaving: false, onSave: vi.fn(), onReset: vi.fn() };
    rerender(<List defaults={{ source: 'everyone', manage }} />);
    fireEvent.click(byId('tickets-view-picker-save-default')!);
    expect(manage.onSave).toHaveBeenCalled();
    expect(byId('tickets-view-picker-reset-default')?.disabled).toBe(true);

    rerender(<List defaults={{ source: 'board', manage: { ...manage, canReset: true } }} />);
    expect(automation('default-source')?.textContent).toBe("This board's default");
    fireEvent.click(byId('tickets-view-picker-reset-default')!);
    expect(manage.onReset).toHaveBeenCalled();

    rerender(<List defaults={{ source: 'everyone', manage: { ...manage, scope: 'everyone' } }} />);
    expect(byId('tickets-view-picker-save-default')?.textContent).toBe('Save as the default for everyone');
    expect(byId('tickets-view-picker-reset-default')).toBeNull();
  });
});
