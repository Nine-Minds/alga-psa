/* @vitest-environment jsdom */

import React from 'react';
import { useFormFieldControl } from '@alga-psa/ui/components/FormFieldContext';
import { describe, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

import CreateTicketFromAssetButton from './CreateTicketFromAssetButton';
import { AssetCrossFeatureProvider } from '../context/AssetCrossFeatureContext';

const mockGetAllPriorities = vi.fn();
const mockGetTicketStatuses = vi.fn();
const mockHandleError = vi.fn();
const mockPush = vi.fn();
const mockToastSuccess = vi.fn();
const mockToastError = vi.fn();
const mockCreateTicketFromAsset = vi.fn();
const mockGetAllBoards = vi.fn();
const mockGetAssetTicketContactOptions = vi.fn();

vi.mock('@alga-psa/reference-data/actions', () => ({
  getAllPriorities: (...args: unknown[]) => mockGetAllPriorities(...args),
  getTicketStatuses: (...args: unknown[]) => mockGetTicketStatuses(...args),
}));

vi.mock('../actions/assetGroupActions', () => ({
  addAssetsToGroup: vi.fn(),
  createAssetGroup: vi.fn(),
  listAssetGroups: vi.fn(async () => []),
  getAssetTicketContactOptions: (...args: unknown[]) => mockGetAssetTicketContactOptions(...args),
}));

vi.mock('next/navigation', () => ({
  useRouter: () => ({
    push: mockPush,
  }),
}));

vi.mock('react-hot-toast', () => ({
  toast: {
    success: (...args: unknown[]) => mockToastSuccess(...args),
    error: (...args: unknown[]) => mockToastError(...args),
  },
}));

vi.mock('@alga-psa/ui/lib/errorHandling', () => ({
  handleError: (...args: unknown[]) => mockHandleError(...args),
  isActionMessageError: () => false,
  isActionPermissionError: () => false,
}));

vi.mock('@alga-psa/ui/lib/i18n/client', () => {
  // Stable singleton: the component keys a useEffect on `t`; a fresh function
  // per hook call re-fires the effect every render (async re-render loop).
  const t = (key: string, options?: string | Record<string, unknown>) => {
    if (typeof options === 'string') return options;
    const text = typeof options?.defaultValue === 'string' ? options.defaultValue : key;
    return text.replace(/{{\s*([^{}\s]+)\s*}}/g, (_match, name: string) =>
      String(options?.[name] ?? '')
    );
  };
  const translation = { t };
  return { useTranslation: () => translation };
});

vi.mock('@alga-psa/ui/ui-reflection/useRegisterUIComponent', () => ({
  useRegisterUIComponent: () => ({}),
}));

vi.mock('@alga-psa/ui/ui-reflection/withDataAutomationId', () => ({
  withDataAutomationId: ({ id }: { id: string }) => ({ id }),
}));

vi.mock('@alga-psa/ui/components/Button', () => ({
  Button: ({ children, ...props }: any) => <button {...props}>{children}</button>,
}));

vi.mock('@alga-psa/ui/components/Dialog', () => ({
  Dialog: ({ isOpen, title, children, footer }: any) =>
    isOpen ? (
      <div>
        <h1>{title}</h1>
        {children}
        {footer}
      </div>
    ) : null,
}));

vi.mock('@alga-psa/ui/components/CustomSelect', () => ({
  __esModule: true,
  default: function MockSelect({ id, label, options = [], value, onValueChange, placeholder, disabled }: any) {
    const field = useFormFieldControl(id);
    return (
      <label>
        <span>{label}</span>
        <select
          id={id}
          {...field.aria}
          aria-label={label}
          value={value ?? ''}
          onChange={(event) => onValueChange(event.target.value)}
          disabled={disabled}
        >
          <option value="">{placeholder ?? 'Select option'}</option>
          {options.map((option: any) => (
            <option key={option.value} value={option.value}>
              {option.label}
            </option>
          ))}
        </select>
      </label>
    );
  },
}));

vi.mock('@alga-psa/ui/components/Input', () => ({
  Input: ({ label, value, onChange, placeholder }: any) => (
    <label>
      <span>{label}</span>
      <input aria-label={label} value={value} onChange={onChange} placeholder={placeholder} />
    </label>
  ),
}));

vi.mock('@alga-psa/ui/components/TextArea', () => ({
  TextArea: ({ label, value, onChange, placeholder }: any) => (
    <label>
      <span>{label}</span>
      <textarea aria-label={label} value={value} onChange={onChange} placeholder={placeholder} />
    </label>
  ),
}));

describe('CreateTicketFromAssetButton board-scoped statuses', () => {
  beforeEach(() => {
    // No global auto-cleanup in this package's vitest config: without this the
    // previous test's dialog is still mounted and every query is ambiguous.
    cleanup();
    vi.clearAllMocks();

    mockGetAllPriorities.mockResolvedValue([
      { priority_id: 'priority-1', priority_name: 'Medium' },
    ]);

    mockGetAllBoards.mockResolvedValue([
      { board_id: 'board-1', board_name: 'Service Desk', is_default: true },
      { board_id: 'board-2', board_name: 'Projects', is_default: false },
    ]);

    mockGetTicketStatuses.mockImplementation(async (boardId: string) => {
      if (boardId === 'board-1') {
        return [
          { status_id: 'status-1', name: 'New', is_default: true },
          { status_id: 'status-2', name: 'In Progress', is_default: false },
        ];
      }

      if (boardId === 'board-2') {
        return [
          { status_id: 'status-3', name: 'Planned', is_default: true },
        ];
      }

      return [];
    });

    mockCreateTicketFromAsset.mockResolvedValue({
      ticket_id: 'ticket-1',
    });

    mockGetAssetTicketContactOptions.mockResolvedValue({ options: [], preselect: null });
  });

  const renderButton = () =>
    render(
      <AssetCrossFeatureProvider
        value={{
          renderQuickAddTicket: vi.fn(),
          openTicketDetailsDrawer: vi.fn(),
          createTicketFromAsset: mockCreateTicketFromAsset,
          getAllBoards: mockGetAllBoards,
          rmm: {
            getAssetRmmData: vi.fn(),
            refreshAssetRmmData: vi.fn(),
            triggerRmmReboot: vi.fn(),
            getAssetRemoteControlTypes: vi.fn(async () => []),
            getAssetRemoteControlUrl: vi.fn(async () => null),
          },
        }}
      >
        <CreateTicketFromAssetButton
          asset={{
            asset_id: 'asset-1',
            client_id: 'client-1',
            name: 'Router',
          } as any}
        />
      </AssetCrossFeatureProvider>
    );

  it('links the missing fields and shows errors on blur before submission', async () => {
    const user = userEvent.setup();
    renderButton();
    await user.click(screen.getByRole('button', { name: 'Add ticket' }));
    await user.selectOptions(await screen.findByRole('combobox', { name: 'Board' }), '');
    await user.clear(screen.getByPlaceholderText('Enter ticket title'));
    expect(screen.queryByText('Enter a title.')).toBeNull();
    await user.tab();
    expect(await screen.findByText('Enter a title.')).toBeTruthy();
    await user.click(screen.getByRole('button', { name: 'Save' }));
    expect(Array.from(document.querySelectorAll('[data-field-link]'), link => link.textContent))
      .toEqual(['Title', 'Board', 'Status', 'Priority']);
    expect(mockCreateTicketFromAsset).not.toHaveBeenCalled();
  });

  it('ignores another form submission while the ticket is being created', async () => {
    const user = userEvent.setup();
    mockCreateTicketFromAsset.mockReturnValueOnce(new Promise(() => {}));
    renderButton();
    await user.click(screen.getByRole('button', { name: 'Add ticket' }));
    await user.selectOptions(await screen.findByRole('combobox', { name: 'Priority' }), 'priority-1');
    const form = screen.getByRole<HTMLButtonElement>('button', { name: 'Save' }).form!;
    fireEvent.submit(form);
    fireEvent.submit(form);
    expect(mockCreateTicketFromAsset).toHaveBeenCalledTimes(1);
  });

  it('T033: loads and submits statuses for the selected board only', async () => {
    const user = userEvent.setup();

    renderButton();

    await user.click(screen.getByRole('button', { name: 'Add ticket' }));

    const boardSelect = await screen.findByRole('combobox', { name: 'Board' });
    const statusSelect = await screen.findByRole('combobox', { name: 'Status' });
    const prioritySelect = await screen.findByRole('combobox', { name: 'Priority' });

    await waitFor(() => expect(mockGetTicketStatuses).toHaveBeenCalledWith('board-1'));
    expect(mockGetTicketStatuses).not.toHaveBeenCalledWith();
    expect((statusSelect as HTMLSelectElement).value).toBe('status-1');
    expect(screen.getByRole('option', { name: 'New' })).toBeTruthy();
    expect(screen.queryByRole('option', { name: 'Planned' })).toBeNull();

    await user.selectOptions(statusSelect, 'status-2');
    expect((statusSelect as HTMLSelectElement).value).toBe('status-2');

    await user.selectOptions(boardSelect, 'board-2');

    await waitFor(() => expect(mockGetTicketStatuses).toHaveBeenLastCalledWith('board-2'));
    await waitFor(() => expect((statusSelect as HTMLSelectElement).value).toBe('status-3'));

    expect(screen.getByRole('option', { name: 'Planned' })).toBeTruthy();
    expect(screen.queryByRole('option', { name: 'In Progress' })).toBeNull();

    await user.selectOptions(prioritySelect, 'priority-1');
    await user.click(screen.getByRole('button', { name: 'Save' }));

    expect(mockCreateTicketFromAsset).toHaveBeenCalledWith({
      title: 'Issue with Router',
      description: '',
      priority_id: 'priority-1',
      status_id: 'status-3',
      board_id: 'board-2',
      asset_id: 'asset-1',
      client_id: 'client-1',
    });
    expect(mockPush).toHaveBeenCalledWith('/msp/tickets/ticket-1');
    expect(mockToastSuccess).toHaveBeenCalledWith('Ticket created successfully');
  });

  it('T123: a shared workspace offers its users and files for the one chosen', async () => {
    const user = userEvent.setup();

    // Three users: nobody is preselected, so the dialog has to offer them.
    mockGetAssetTicketContactOptions.mockResolvedValue({
      options: [
        { contact_name_id: 'contact-1', contact_name: 'Dorothy Gale' },
        { contact_name_id: 'contact-2', contact_name: 'Wanda West' },
        { contact_name_id: 'contact-3', contact_name: null },
      ],
      preselect: null,
    });

    renderButton();

    await user.click(screen.getByRole('button', { name: 'Add ticket' }));

    const contactSelect = await screen.findByLabelText('Contact');
    expect(screen.getByRole('option', { name: 'Dorothy Gale' })).toBeTruthy();
    expect(screen.getByRole('option', { name: 'Wanda West' })).toBeTruthy();
    // A contact with no name still has to be pickable.
    expect(screen.getByRole('option', { name: 'Unnamed contact' })).toBeTruthy();

    await user.selectOptions(contactSelect, 'contact-2');
    await user.selectOptions(await screen.findByRole('combobox', { name: 'Priority' }), 'priority-1');
    await user.click(screen.getByRole('button', { name: 'Save' }));

    expect(mockCreateTicketFromAsset).toHaveBeenCalledWith(
      expect.objectContaining({ contact_name_id: 'contact-2' })
    );
  });

  it('T123: a single option is preselected without a choice to make', async () => {
    const user = userEvent.setup();

    mockGetAssetTicketContactOptions.mockResolvedValue({
      options: [{ contact_name_id: 'contact-9', contact_name: 'Glinda Good' }],
      preselect: 'contact-9',
    });

    renderButton();

    await user.click(screen.getByRole('button', { name: 'Add ticket' }));

    const contactSelect = await screen.findByLabelText('Contact');
    await waitFor(() => expect((contactSelect as HTMLSelectElement).value).toBe('contact-9'));

    await user.selectOptions(await screen.findByRole('combobox', { name: 'Priority' }), 'priority-1');
    await user.click(screen.getByRole('button', { name: 'Save' }));

    expect(mockCreateTicketFromAsset).toHaveBeenCalledWith(
      expect.objectContaining({ contact_name_id: 'contact-9' })
    );
  });
});
