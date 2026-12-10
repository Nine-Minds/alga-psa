/* @vitest-environment jsdom */
/// <reference types="@testing-library/jest-dom/vitest" />

import React from 'react';
import { describe, expect, it, vi, beforeEach } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import BoardsSettings from '../BoardsSettings';
import { toast } from 'react-hot-toast';

const getAllBoardsMock = vi.fn();
const createBoardMock = vi.fn();
const updateBoardMock = vi.fn();
const getBoardTicketStatusesMock = vi.fn();
const getAllPrioritiesMock = vi.fn();
const getAllUsersMock = vi.fn();
const getSlaPoliciesMock = vi.fn();
const getTeamsMock = vi.fn();
const getBoardNotificationSettingsMock = vi.fn();
const saveBoardNotificationSettingsMock = vi.fn();
const getTicketCategoriesByBoardMock = vi.fn();
const useFeatureFlagMock = vi.fn(() => ({ enabled: false }));

vi.mock('@alga-psa/tickets/actions', () => ({
  getAllBoards: (...args: unknown[]) => getAllBoardsMock(...args),
  getBoardListStats: () => Promise.resolve({}),
  createBoard: (...args: unknown[]) => createBoardMock(...args),
  getBoardTicketStatuses: (...args: unknown[]) => getBoardTicketStatusesMock(...args),
  updateBoard: (...args: unknown[]) => updateBoardMock(...args),
  deleteBoard: vi.fn(),
  getBoardCloseRules: () =>
    Promise.resolve({
      require_resolution_comment: false,
      require_time_entry: false,
      require_checklist_complete: false,
      require_no_open_children: false,
      required_fields: [],
      is_enabled: true,
    }),
  upsertBoardCloseRules: vi.fn(),
  getBoardAutoCloseRules: () => Promise.resolve([]),
  createBoardAutoCloseRule: vi.fn(),
  updateBoardAutoCloseRule: vi.fn(),
  deleteBoardAutoCloseRule: vi.fn(),
}));

const listEmailSendersMock = vi.fn(async () => ({ senders: [], routes: [] }));
const listSelectableSendersMock = vi.fn(async () => ({ effectiveSenderAddress: 'provider@example.test', effectiveSenderDisplayName: 'Support' }));
const setEmailSenderRouteMock = vi.fn();
const clearEmailSenderRouteMock = vi.fn();
const renderBoardsSettings = () => render(<BoardsSettings listEmailSenders={listEmailSendersMock} listSelectableSenders={listSelectableSendersMock} setEmailSenderRoute={setEmailSenderRouteMock} clearEmailSenderRoute={clearEmailSenderRouteMock} />);

vi.mock('@alga-psa/tickets/actions/board-actions/boardActions', () => ({
  getAllBoards: (...args: unknown[]) => getAllBoardsMock(...args),
  getBoardListStats: () => Promise.resolve({}),
  createBoard: (...args: unknown[]) => createBoardMock(...args),
  updateBoard: (...args: unknown[]) => updateBoardMock(...args),
  deleteBoard: vi.fn(),
}));

vi.mock('@alga-psa/tickets/actions/board-actions/boardTicketStatusActions', () => ({
  getBoardTicketStatuses: (...args: unknown[]) => getBoardTicketStatusesMock(...args),
}));

vi.mock('../../../actions/close-rules/closeRuleActions', () => ({
  getBoardCloseRules: () =>
    Promise.resolve({
      require_resolution_comment: false,
      require_time_entry: false,
      require_checklist_complete: false,
      require_no_open_children: false,
      required_fields: [],
      is_enabled: true,
    }),
  upsertBoardCloseRules: vi.fn(),
  getBoardAutoCloseRules: () => Promise.resolve([]),
  createBoardAutoCloseRule: vi.fn(),
  updateBoardAutoCloseRule: vi.fn(),
  deleteBoardAutoCloseRule: vi.fn(),
}));

vi.mock('@alga-psa/reference-data/actions', () => ({
  getAvailableReferenceData: vi.fn().mockResolvedValue([]),
  importReferenceData: vi.fn(),
  checkImportConflicts: vi.fn().mockResolvedValue([]),
  getAllPriorities: (...args: unknown[]) => getAllPrioritiesMock(...args),
}));

vi.mock('@alga-psa/reference-data/actions/referenceDataActions', () => ({
  getAvailableReferenceData: vi.fn().mockResolvedValue([]),
  importReferenceData: vi.fn(),
  checkImportConflicts: vi.fn().mockResolvedValue([]),
}));

vi.mock('@alga-psa/reference-data/actions/priorityActions', () => ({
  getAllPriorities: (...args: unknown[]) => getAllPrioritiesMock(...args),
}));

vi.mock('@alga-psa/user-composition/actions', () => ({
  getAllUsers: (...args: unknown[]) => getAllUsersMock(...args),
  getUserAvatarUrlsBatchAction: vi.fn(),
}));

vi.mock('@alga-psa/user-composition/actions/userQueryActions', () => ({
  getAllUsers: (...args: unknown[]) => getAllUsersMock(...args),
}));

vi.mock('@alga-psa/user-composition/actions/avatarActions', () => ({
  getUserAvatarUrlsBatchAction: vi.fn(),
}));

vi.mock('@alga-psa/sla/actions', () => ({
  getSlaPolicies: (...args: unknown[]) => getSlaPoliciesMock(...args),
}));

vi.mock('@alga-psa/teams/actions', () => ({
  getTeams: (...args: unknown[]) => getTeamsMock(...args),
  getTeamAvatarUrlsBatchAction: vi.fn(),
}));

vi.mock('@alga-psa/teams/actions/team-actions/teamActions', () => ({
  getTeams: (...args: unknown[]) => getTeamsMock(...args),
}));

vi.mock('@alga-psa/teams/actions/team-actions/avatarActions', () => ({
  getTeamAvatarUrlsBatchAction: vi.fn(),
}));

vi.mock('@alga-psa/teams/actions/team-actions/teamActionErrors', () => ({
  isTeamActionError: () => false,
}));

vi.mock('@alga-psa/auth/actions/permissionActions', () => ({
  checkCurrentUserPermissions: async (checks: Array<{ resource: string; action: string }>) =>
    checks.map((c) => ({ ...c, granted: true })),
}));

vi.mock('@alga-psa/ui/hooks', () => ({
  useFeatureFlag: () => useFeatureFlagMock(),
}));

vi.mock('react-hot-toast', () => ({
  toast: {
    success: vi.fn(),
    error: vi.fn(),
  },
}));

vi.mock('@alga-psa/ui/lib/errorHandling', () => ({
  getErrorMessage: (error: unknown) => {
    if (error && typeof error === 'object' && 'actionError' in error) return String((error as any).actionError);
    if (error && typeof error === 'object' && 'permissionError' in error) return String((error as any).permissionError);
    return error instanceof Error ? error.message : String(error);
  },
  handleError: vi.fn(),
  isActionMessageError: (value: unknown) => Boolean(value && typeof value === 'object' && 'actionError' in value),
  isActionPermissionError: (value: unknown) => Boolean(value && typeof value === 'object' && 'permissionError' in value),
}));

vi.mock('@alga-psa/ui/lib/i18n/client', () => ({
  useTranslation: () => ({
    t: (key: string) => key,
  }),
}));

vi.mock('@alga-psa/ui/components/Button', () => ({
  Button: ({ children, id, ...props }: React.ButtonHTMLAttributes<HTMLButtonElement> & { id: string }) => (
    <button {...props} data-testid={id}>
      {children}
    </button>
  ),
}));

vi.mock('@alga-psa/ui/components/Dialog', () => ({
  Dialog: ({ isOpen, children }: { isOpen: boolean; children: React.ReactNode }) => (isOpen ? <div>{children}</div> : null),
  DialogContent: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  DialogFooter: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));

vi.mock('@alga-psa/ui/components/Input', () => ({
  Input: (props: React.InputHTMLAttributes<HTMLInputElement>) => <input {...props} />,
}));

vi.mock('@alga-psa/ui/components/Checkbox', () => ({
  Checkbox: (props: React.InputHTMLAttributes<HTMLInputElement>) => <input type="checkbox" {...props} />,
}));

vi.mock('@alga-psa/ui/components/Label', () => ({
  Label: ({ children, htmlFor }: { children: React.ReactNode; htmlFor?: string }) => <label htmlFor={htmlFor}>{children}</label>,
}));

vi.mock('@alga-psa/ui/components/ConfirmationDialog', () => ({
  ConfirmationDialog: () => null,
}));

vi.mock('@alga-psa/ui', () => ({
  DeleteEntityDialog: () => null,
}));

vi.mock('@alga-psa/ui/components/Alert', () => ({
  Alert: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  AlertDescription: ({ children, ...props }: React.HTMLAttributes<HTMLDivElement>) => <div {...props}>{children}</div>,
}));

vi.mock('@alga-psa/ui/components/Switch', () => ({
  Switch: ({ checked, onCheckedChange, id }: { checked?: boolean; onCheckedChange?: (checked: boolean) => void; id?: string }) => (
    <input
      data-testid={id}
      type="checkbox"
      checked={checked}
      onChange={(event) => onCheckedChange?.(event.target.checked)}
    />
  ),
}));

vi.mock('@alga-psa/ui/components/ViewSwitcher', () => ({
  __esModule: true,
  default: ({
    currentView,
    onChange,
    options,
  }: {
    currentView: string;
    onChange: (value: string) => void;
    options: Array<{ value: string; label: string; id?: string; disabled?: boolean }>;
  }) => (
    <div>
      {options.map((option) => (
        <button
          key={option.value}
          type="button"
          data-testid={option.id}
          data-value={option.value}
          aria-pressed={currentView === option.value}
          disabled={option.disabled}
          onClick={() => onChange(option.value)}
        >
          {option.label}
        </button>
      ))}
    </div>
  ),
}));

vi.mock('@alga-psa/ui/components/CustomSelect', () => ({
  __esModule: true,
  default: ({
    id,
    value,
    options,
    onValueChange,
    disabled,
  }: {
    id?: string;
    value?: string;
    options: Array<{ value: string; label: string }>;
    onValueChange: (value: string) => void;
    disabled?: boolean;
  }) => (
    <select
      data-testid={id}
      disabled={disabled}
      value={value || ''}
      onChange={(event) => onValueChange(event.target.value)}
    >
      {options.map((option) => (
        <option key={option.value} value={option.value}>
          {option.label}
        </option>
      ))}
    </select>
  ),
}));

vi.mock('@alga-psa/ui/components/DropdownMenu', () => ({
  DropdownMenu: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  DropdownMenuTrigger: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  DropdownMenuContent: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  DropdownMenuItem: ({ children, ...props }: React.HTMLAttributes<HTMLDivElement>) => <div {...props}>{children}</div>,
}));

vi.mock('@alga-psa/ui/components/UserPicker', () => ({
  __esModule: true,
  default: () => <div data-testid="user-picker" />,
}));

vi.mock('@alga-psa/ui/components/UserAndTeamPicker', () => ({
  __esModule: true,
  default: () => <div data-testid="user-team-picker" />,
}));

// The editor accordion opens with only the first (General) section expanded;
// every other section renders its body only once expanded, so tests must open
// the section they interact with.
const expandSection = (id: string) => {
  const toggle = document.getElementById(`board-editor-section-${id}`);
  if (toggle) {
    fireEvent.click(toggle);
  }
};

vi.mock('../../../actions/board-actions/boardNotificationActions', () => ({
  getBoardNotificationSettings: (...args: unknown[]) => getBoardNotificationSettingsMock(...args),
  saveBoardNotificationSettings: (...args: unknown[]) => saveBoardNotificationSettingsMock(...args),
}));

vi.mock('../../../actions/ticketCategoryActions', () => ({
  getTicketCategoriesByBoard: (...args: unknown[]) => getTicketCategoriesByBoardMock(...args),
}));

vi.mock('@alga-psa/ui/components/MultiUserAndTeamPicker', () => ({
  __esModule: true,
  default: ({ id, onValuesChange, onTeamValuesChange }: any) => (
    <div id={id}>
      <button type="button" id={`${id}-pick-user`} onClick={() => onValuesChange(['user-1'])} />
      <button type="button" id={`${id}-pick-team`} onClick={() => onTeamValuesChange(['team-1'])} />
    </div>
  ),
}));

vi.mock('@alga-psa/ui/components/MultiUserPicker', () => ({
  __esModule: true,
  default: ({ id, onValuesChange }: any) => (
    <div id={id}>
      <button type="button" id={`${id}-pick`} onClick={() => onValuesChange(['user-2'])} />
    </div>
  ),
}));

vi.mock('@alga-psa/ui/components/EmailRecipientsInput', () => ({
  EmailRecipientsInput: ({ id, value, onChange, invalidEntries, onInvalidEntriesChange }: any) => (
    <div id={id} data-invalid-count={(invalidEntries ?? []).length}>
      <button
        type="button"
        id={`${id}-add`}
        onClick={() => onChange([...value, { email: 'queue-dl@msp.test' }])}
      />
      <button type="button" id={`${id}-add-invalid`} onClick={() => onInvalidEntriesChange?.(['not an address'])} />
      <button type="button" id={`${id}-clear-invalid`} onClick={() => onInvalidEntriesChange?.([])} />
    </div>
  ),
}));

// The Button/Switch mocks surface their id as data-testid.
const findById = (id: string) => document.getElementById(id) ?? document.querySelector(`[data-testid="${id}"]`);

describe('BoardsSettings notifications section', () => {
  const click = (id: string) => {
    const el = findById(id);
    expect(el, `element #${id}`).toBeTruthy();
    fireEvent.click(el as HTMLElement);
  };

  const openEditor = async () => {
    renderBoardsSettings();
    await waitFor(() => {
      expect(document.querySelector('[id^="board-row-"]')).toBeTruthy();
    });
    fireEvent.click(document.getElementById('board-row-board-source')!);
    // The row opens the editor via the actions menu or row click; fall back to the edit item.
    await waitFor(() => {
      expect(findById('board-editor-back')).toBeTruthy();
    });
    await waitFor(() => {
      expect(getBoardNotificationSettingsMock).toHaveBeenCalledWith('board-source');
      expect(getTicketCategoriesByBoardMock).toHaveBeenCalledWith('board-source');
      expect(screen.getByTestId('save-board-button')).toBeEnabled();
    });
    expandSection('notifications');
  };

  beforeEach(() => {
    Object.defineProperty(window, 'localStorage', {
      configurable: true,
      value: { getItem: vi.fn(() => null), setItem: vi.fn(), removeItem: vi.fn(), clear: vi.fn() },
    });
    vi.clearAllMocks();
    useFeatureFlagMock.mockReturnValue({ enabled: false });
    getAllBoardsMock.mockResolvedValue([
      { board_id: 'board-source', board_name: 'Support', display_order: 10, is_inactive: false },
    ]);
    updateBoardMock.mockResolvedValue({ board_id: 'board-source' });
    getBoardTicketStatusesMock.mockResolvedValue([
      { status_id: 'status-new', name: 'New', is_closed: false, is_default: true, order_number: 10 },
      { status_id: 'status-done', name: 'Done', is_closed: true, is_default: false, order_number: 20 },
    ]);
    getAllPrioritiesMock.mockResolvedValue([]);
    getAllUsersMock.mockResolvedValue([]);
    getSlaPoliciesMock.mockResolvedValue([]);
    getTeamsMock.mockResolvedValue([]);
    getBoardNotificationSettingsMock.mockResolvedValue({
      rules: [],
      default_watcher_user_ids: [],
    });
    getTicketCategoriesByBoardMock.mockResolvedValue({
      categories: [],
      boardConfig: { category_type: 'custom', priority_type: 'custom' },
    });
    saveBoardNotificationSettingsMock.mockImplementation(async (_id: string, input: any) => input);
  });

  it('adds and removes rules with unique, index-based element ids', async () => {
    getAllPrioritiesMock.mockResolvedValue([
      { priority_id: 'prio-high', priority_name: 'High', item_type: 'ticket', order_number: 1, is_from_itil_standard: false },
    ]);
    getTicketCategoriesByBoardMock.mockResolvedValue({
      categories: [
        { category_id: 'cat-net', category_name: 'Network', board_id: 'board-source', display_order: 1 },
      ],
      boardConfig: { category_type: 'custom', priority_type: 'custom' },
    });
    await openEditor();

    click('add-board-notification-rule-button');
    click('add-board-notification-rule-button');

    // Expand filters and enable escalation on both rules so every interactive control is mounted.
    click('board-notification-rule-0-escalation-enabled');
    click('board-notification-rule-1-escalation-enabled');
    click('board-notification-rule-0-filters-toggle');
    click('board-notification-rule-1-filters-toggle');

    expect(document.getElementById('board-notification-rule-0')).toBeTruthy();
    expect(document.getElementById('board-notification-rule-1')).toBeTruthy();
    expect(document.getElementById('board-notification-rule-1-status-status-new')).toBeTruthy();
    expect(document.getElementById('board-notification-rule-1-status-status-done')).toBeTruthy();
    expect(document.getElementById('board-notification-rule-1-customer-reply')).toBeTruthy();
    expect(findById('board-notification-rule-1-escalation-enabled')).toBeTruthy();
    expect(document.getElementById('board-notification-rule-1-escalation-minutes')).toBeTruthy();
    expect(document.getElementById('board-notification-rule-1-filters-toggle')).toBeTruthy();
    expect(document.getElementById('board-notification-rule-1-priority-prio-high')).toBeTruthy();
    expect(document.getElementById('board-notification-rule-1-category-cat-net')).toBeTruthy();
    expect(document.getElementById('board-notification-rule-1-deliver-email')).toBeTruthy();
    expect(document.getElementById('board-notification-rule-1-deliver-in-app')).toBeTruthy();

    const section = document.getElementById('board-notification-rule-0')!.parentElement!;
    const ids = Array.from(section.querySelectorAll('[id]')).map((el) => el.id);
    expect(ids.length).toBeGreaterThan(20);
    expect(new Set(ids).size).toBe(ids.length);
    for (const el of Array.from(section.querySelectorAll('input,button'))) {
      expect(el.id || el.getAttribute('data-testid'), 'interactive element has an id').toBeTruthy();
    }
    const allIds = Array.from(section.querySelectorAll('[id],[data-testid]')).map(
      (el) => el.id || (el.getAttribute('data-testid') as string)
    );
    expect(new Set(allIds).size).toBe(allIds.length);

    click('board-notification-rule-0-remove');
    expect(document.getElementById('board-notification-rule-1')).toBeNull();
    expect(document.getElementById('board-notification-rule-0')).toBeTruthy();
  });

  it('blocks save and shows a message when a rule has no trigger or no recipient', async () => {
    await openEditor();
    click('add-board-notification-rule-button');
    click('board-notification-rule-0-recipients-pick-user');

    // Uncheck the only trigger.
    click('board-notification-rule-0-create');
    click('save-board-section-notifications');
    await waitFor(() => {
      expect(screen.getByTestId('board-editor-section-error-notifications')).toHaveTextContent(
        'ticketing.boards.editor.sections.notificationsTriggerRequired'
      );
    });

    // Re-enable the trigger and add a second rule that has a trigger but no recipient.
    click('board-notification-rule-0-create');
    click('add-board-notification-rule-button');
    click('save-board-section-notifications');
    await waitFor(() => {
      expect(screen.getByTestId('board-editor-section-error-notifications')).toHaveTextContent(
        'ticketing.boards.editor.sections.notificationsRecipientRequired'
      );
    });

    expect(updateBoardMock).not.toHaveBeenCalled();
    expect(saveBoardNotificationSettingsMock).not.toHaveBeenCalled();
  });

  it('accepts a rule whose only trigger is a client reply on an unassigned ticket', async () => {
    await openEditor();
    click('add-board-notification-rule-button');
    click('board-notification-rule-0-recipients-pick-user');

    // Swap the create trigger for the client-reply one: still exactly one trigger.
    click('board-notification-rule-0-create');
    click('board-notification-rule-0-client-reply');
    click('save-board-section-notifications');

    await waitFor(() => {
      expect(saveBoardNotificationSettingsMock).toHaveBeenCalledTimes(1);
    });
    const [, payload] = saveBoardNotificationSettingsMock.mock.calls[0];
    expect(payload.rules[0]).toMatchObject({
      notify_on_create: false,
      notify_on_unassigned_client_reply: true,
      status_ids: [],
    });
  });

  it('saves rules and default watchers through saveBoardNotificationSettings, reusing stable rule ids', async () => {
    getBoardNotificationSettingsMock.mockResolvedValue({
      rules: [
        {
          rule_id: 'rule-existing',
          notify_on_create: true,
          status_ids: [],
          user_ids: ['user-9'],
          team_ids: [],
          is_enabled: true,
        },
      ],
      default_watcher_user_ids: [],
    });
    await openEditor();
    await waitFor(() => {
      expect(document.getElementById('board-notification-rule-0')).toBeTruthy();
    });

    click('add-board-notification-rule-button');
    click('board-notification-rule-1-create');
    click('board-notification-rule-1-status-status-new');
    click('board-notification-rule-1-recipients-pick-user');
    click('board-notification-rule-1-recipients-pick-team');
    click('board-notification-rule-1-enabled');
    click('board-default-watchers-picker-pick');

    click('save-board-section-notifications');

    await waitFor(() => {
      expect(saveBoardNotificationSettingsMock).toHaveBeenCalledTimes(1);
    });
    const [boardId, payload] = saveBoardNotificationSettingsMock.mock.calls[0];
    expect(boardId).toBe('board-source');
    expect(payload).toEqual({
      rules: [
        {
          rule_id: 'rule-existing',
          notify_on_create: true,
          notify_on_unassigned_client_reply: false,
          notify_on_customer_reply: false,
          only_when_unassigned: false,
          exclude_automated_alerts: false,
          filter_priority_ids: [],
          filter_category_ids: [],
          filter_ticket_origins: [],
          deliver_email: true,
          deliver_in_app: true,
          unassigned_escalation_minutes: null,
          escalation_repeat_minutes: null,
          escalation_max_reminders: 3,
          status_ids: [],
          user_ids: ['user-9'],
          team_ids: [],
          email_addresses: [],
          chat_channels: [],
          is_enabled: true,
        },
        {
          rule_id: undefined,
          notify_on_create: false,
          notify_on_unassigned_client_reply: false,
          notify_on_customer_reply: false,
          only_when_unassigned: false,
          exclude_automated_alerts: false,
          filter_priority_ids: [],
          filter_category_ids: [],
          filter_ticket_origins: [],
          deliver_email: true,
          deliver_in_app: true,
          unassigned_escalation_minutes: null,
          escalation_repeat_minutes: null,
          escalation_max_reminders: 3,
          status_ids: ['status-new'],
          user_ids: ['user-1'],
          team_ids: ['team-1'],
          email_addresses: [],
          chat_channels: [],
          is_enabled: false,
        },
      ],
      default_watcher_user_ids: ['user-2'],
    });
    expect(updateBoardMock).toHaveBeenCalled();
  });
  it('gives each rule a unique email input id, accepts an addresses-only rule and sends email_addresses', async () => {
    await openEditor();
    click('add-board-notification-rule-button');
    click('add-board-notification-rule-button');
    expect(document.getElementById('board-notification-rule-0-emails')).toBeTruthy();
    expect(document.getElementById('board-notification-rule-1-emails')).toBeTruthy();

    // Rule 0 has no user/team, only an address; rule 1 is removed to keep the payload simple.
    click('board-notification-rule-1-remove');
    click('board-notification-rule-0-emails-add');
    click('save-board-section-notifications');

    await waitFor(() => {
      expect(saveBoardNotificationSettingsMock).toHaveBeenCalledTimes(1);
    });
    const [, payload] = saveBoardNotificationSettingsMock.mock.calls[0];
    expect(payload.rules).toHaveLength(1);
    expect(payload.rules[0]).toMatchObject({
      user_ids: [],
      team_ids: [],
      email_addresses: ['queue-dl@msp.test'],
    });
  });

  it('loads stored addresses into the rule and blocks save while an invalid entry is present', async () => {
    getBoardNotificationSettingsMock.mockResolvedValue({
      rules: [
        {
          rule_id: 'rule-existing',
          notify_on_create: true,
          status_ids: [],
          user_ids: [],
          team_ids: [],
          email_addresses: ['stored-dl@msp.test'],
          is_enabled: true,
        },
      ],
      default_watcher_user_ids: [],
    });
    await openEditor();
    await waitFor(() => {
      expect(document.getElementById('board-notification-rule-0-emails')).toBeTruthy();
    });

    // The section is only saveable once dirty: add a second address, then an invalid entry.
    click('board-notification-rule-0-emails-add');
    click('board-notification-rule-0-emails-add-invalid');
    click('save-board-section-notifications');
    await waitFor(() => {
      expect(screen.getByTestId('board-editor-section-error-notifications')).toHaveTextContent(
        'ticketing.boards.editor.sections.notificationsEmailInvalid'
      );
    });
    expect(saveBoardNotificationSettingsMock).not.toHaveBeenCalled();

    click('board-notification-rule-0-emails-clear-invalid');
    click('save-board-section-notifications');
    await waitFor(() => {
      expect(saveBoardNotificationSettingsMock).toHaveBeenCalledTimes(1);
    });
    expect(saveBoardNotificationSettingsMock.mock.calls[0][1].rules[0].email_addresses).toEqual(['stored-dl@msp.test', 'queue-dl@msp.test']);
  });

  it('supports customer-reply as a sole trigger and persists notify_on_customer_reply', async () => {
    await openEditor();
    click('add-board-notification-rule-button');
    click('board-notification-rule-0-recipients-pick-user');

    click('board-notification-rule-0-create');
    click('board-notification-rule-0-customer-reply');
    click('save-board-section-notifications');

    await waitFor(() => {
      expect(saveBoardNotificationSettingsMock).toHaveBeenCalledTimes(1);
    });
    const [, payload] = saveBoardNotificationSettingsMock.mock.calls[0];
    expect(payload.rules[0]).toMatchObject({
      notify_on_create: false,
      notify_on_unassigned_client_reply: false,
      notify_on_customer_reply: true,
      status_ids: [],
      unassigned_escalation_minutes: null,
    });
  });

  it('configures unassigned escalation, renders acknowledgment copy, validates numeric bounds, and clears on disable', async () => {
    await openEditor();
    click('add-board-notification-rule-button');
    click('board-notification-rule-0-recipients-pick-user');

    // Assignment-acknowledgment helper copy is always shown in the escalation block.
    expect(screen.getByText('ticketing.boards.editor.sections.notificationsEscalationHelp')).toBeInTheDocument();

    // Uncheck create so escalation acts as the sole trigger.
    click('board-notification-rule-0-create');
    click('board-notification-rule-0-escalation-enabled');

    const thresholdInput = document.getElementById('board-notification-rule-0-escalation-minutes') as HTMLInputElement;
    const repeatInput = document.getElementById('board-notification-rule-0-escalation-repeat-minutes') as HTMLInputElement;
    const maxInput = document.getElementById('board-notification-rule-0-escalation-max-reminders') as HTMLInputElement;
    expect(thresholdInput.value).toBe('15');
    expect(repeatInput.value).toBe('');
    expect(maxInput.value).toBe('3');

    // Threshold < 5 is blocked.
    fireEvent.change(thresholdInput, { target: { value: '4' } });
    click('save-board-section-notifications');
    await waitFor(() => {
      expect(screen.getByTestId('board-editor-section-error-notifications')).toHaveTextContent(
        'ticketing.boards.editor.sections.notificationsEscalationThresholdInvalid'
      );
    });
    expect(saveBoardNotificationSettingsMock).not.toHaveBeenCalled();

    // Threshold > 10080 is blocked.
    fireEvent.change(thresholdInput, { target: { value: '10081' } });
    click('save-board-section-notifications');
    await waitFor(() => {
      expect(screen.getByTestId('board-editor-section-error-notifications')).toHaveTextContent(
        'ticketing.boards.editor.sections.notificationsEscalationThresholdInvalid'
      );
    });

    // Repeat interval out of bounds is blocked.
    fireEvent.change(thresholdInput, { target: { value: '30' } });
    fireEvent.change(repeatInput, { target: { value: '2' } });
    click('save-board-section-notifications');
    await waitFor(() => {
      expect(screen.getByTestId('board-editor-section-error-notifications')).toHaveTextContent(
        'ticketing.boards.editor.sections.notificationsEscalationRepeatInvalid'
      );
    });

    // Max reminders outside 1..20 is blocked.
    fireEvent.change(repeatInput, { target: { value: '15' } });
    fireEvent.change(maxInput, { target: { value: '21' } });
    click('save-board-section-notifications');
    await waitFor(() => {
      expect(screen.getByTestId('board-editor-section-error-notifications')).toHaveTextContent(
        'ticketing.boards.editor.sections.notificationsEscalationMaxRemindersInvalid'
      );
    });

    fireEvent.change(maxInput, { target: { value: '0' } });
    click('save-board-section-notifications');
    await waitFor(() => {
      expect(screen.getByTestId('board-editor-section-error-notifications')).toHaveTextContent(
        'ticketing.boards.editor.sections.notificationsEscalationMaxRemindersInvalid'
      );
    });
    expect(saveBoardNotificationSettingsMock).not.toHaveBeenCalled();

    // Queue the persisted rule for the post-save reload triggered by handleSaveBoard.
    getBoardNotificationSettingsMock.mockResolvedValueOnce({
      rules: [
        {
          rule_id: 'rule-esc-1',
          notify_on_create: false,
          notify_on_unassigned_client_reply: false,
          notify_on_customer_reply: false,
          only_when_unassigned: false,
          exclude_automated_alerts: false,
          filter_priority_ids: [],
          filter_category_ids: [],
          filter_ticket_origins: [],
          deliver_email: true,
          deliver_in_app: true,
          unassigned_escalation_minutes: 30,
          escalation_repeat_minutes: 15,
          escalation_max_reminders: 5,
          status_ids: [],
          user_ids: ['user-1'],
          team_ids: [],
          email_addresses: [],
          chat_channels: [],
          is_enabled: true,
        },
      ],
      default_watcher_user_ids: [],
    });

    // Valid bounds save cleanly.
    fireEvent.change(maxInput, { target: { value: '5' } });
    click('save-board-section-notifications');
    await waitFor(() => {
      expect(saveBoardNotificationSettingsMock).toHaveBeenCalledTimes(1);
    });
    expect(saveBoardNotificationSettingsMock.mock.calls[0][1].rules[0]).toMatchObject({
      notify_on_create: false,
      unassigned_escalation_minutes: 30,
      escalation_repeat_minutes: 15,
      escalation_max_reminders: 5,
    });

    // Wait for the post-save reload baseline to settle, then toggle escalation OFF to verify clearing.
    await waitFor(() => {
      expect(screen.queryByText('ticketing.boards.editor.unsavedBanner')).toBeNull();
      expect(screen.getByTestId('save-board-button')).toBeEnabled();
    });
    click('board-notification-rule-0-create');
    click('board-notification-rule-0-escalation-enabled');
    expect(document.getElementById('board-notification-rule-0-escalation-minutes')).toBeNull();
    click('save-board-section-notifications');

    await waitFor(() => {
      expect(saveBoardNotificationSettingsMock).toHaveBeenCalledTimes(2);
    });
    expect(saveBoardNotificationSettingsMock.mock.calls[1][1].rules[0]).toMatchObject({
      notify_on_create: true,
      unassigned_escalation_minutes: null,
      escalation_repeat_minutes: null,
    });
  });

  it('expands/collapses filters, renders human-readable summary pills without raw UUIDs, and persists all filter fields', async () => {
    const priorityUuid = '11111111-1111-4111-8111-111111111111';
    const itilPriorityUuid = '22222222-2222-4222-8222-222222222222';
    const parentCatUuid = '33333333-3333-4333-8333-333333333333';
    const childCatUuid = '44444444-4444-4444-8444-444444444444';

    getAllPrioritiesMock.mockResolvedValue([
      { priority_id: priorityUuid, priority_name: 'Critical', item_type: 'ticket', order_number: 1, is_from_itil_standard: false },
      { priority_id: itilPriorityUuid, priority_name: 'P1 - ITIL Only', item_type: 'ticket', order_number: 2, is_from_itil_standard: true, itil_priority_level: 1 },
    ]);
    getTicketCategoriesByBoardMock.mockResolvedValue({
      categories: [
        { category_id: parentCatUuid, category_name: 'Email', board_id: 'board-source', display_order: 1 },
        { category_id: childCatUuid, category_name: 'Delivery', parent_category: parentCatUuid, board_id: 'board-source', display_order: 2 },
      ],
      boardConfig: { category_type: 'custom', priority_type: 'custom' },
    });

    await openEditor();
    click('add-board-notification-rule-button');
    click('board-notification-rule-0-recipients-pick-user');

    // Filters start collapsed.
    expect(document.getElementById('board-notification-rule-0-only-unassigned')).toBeNull();
    expect(screen.queryByTestId('board-notification-rule-0-filter-pills')).toBeNull();

    // Expand filters.
    click('board-notification-rule-0-filters-toggle');
    expect(document.getElementById('board-notification-rule-0-only-unassigned')).toBeTruthy();

    // Custom board only exposes custom priorities, not ITIL-only priorities.
    expect(document.getElementById(`board-notification-rule-0-priority-${priorityUuid}`)).toBeTruthy();
    expect(document.getElementById(`board-notification-rule-0-priority-${itilPriorityUuid}`)).toBeNull();

    // Toggle all filter types.
    click('board-notification-rule-0-only-unassigned');
    click('board-notification-rule-0-exclude-automated');
    click(`board-notification-rule-0-priority-${priorityUuid}`);
    click(`board-notification-rule-0-category-${childCatUuid}`);
    click('board-notification-rule-0-origin-inbound_email');

    // Collapse filters and verify summary pills stay visible with human-readable labels (no raw UUIDs or raw enum keys).
    click('board-notification-rule-0-filters-toggle');
    expect(document.getElementById('board-notification-rule-0-only-unassigned')).toBeNull();

    const pills = screen.getByTestId('board-notification-rule-0-filter-pills');
    expect(pills).toHaveTextContent('ticketing.boards.editor.sections.notificationsFilterOnlyUnassignedPill');
    expect(pills).toHaveTextContent('ticketing.boards.editor.sections.notificationsFilterExcludeAutomatedPill');
    expect(pills).toHaveTextContent('Critical');
    expect(pills).toHaveTextContent('Email / Delivery');
    expect(pills).toHaveTextContent('origin.inboundEmail');
    expect(pills.textContent).not.toContain(priorityUuid);
    expect(pills.textContent).not.toContain(childCatUuid);
    expect(pills.textContent).not.toContain('inbound_email');

    click('save-board-section-notifications');
    await waitFor(() => {
      expect(saveBoardNotificationSettingsMock).toHaveBeenCalledTimes(1);
    });
    expect(saveBoardNotificationSettingsMock.mock.calls[0][1].rules[0]).toMatchObject({
      only_when_unassigned: true,
      exclude_automated_alerts: true,
      filter_priority_ids: [priorityUuid],
      filter_category_ids: [childCatUuid],
      filter_ticket_origins: ['inbound_email'],
    });
  });

  it('controls delivery channels, supports push-only for users/teams, and blocks rules with no active delivery path', async () => {
    await openEditor();
    click('add-board-notification-rule-button');
    click('board-notification-rule-0-recipients-pick-team');

    expect(screen.getByText('ticketing.boards.editor.sections.notificationsDeliveryChannelsHelp')).toBeInTheDocument();

    // Uncheck both Email and In-App/Push -> blocked.
    click('board-notification-rule-0-deliver-email');
    click('board-notification-rule-0-deliver-in-app');
    click('save-board-section-notifications');
    await waitFor(() => {
      expect(screen.getByTestId('board-editor-section-error-notifications')).toHaveTextContent(
        'ticketing.boards.editor.sections.notificationsDeliveryPathRequired'
      );
    });
    expect(saveBoardNotificationSettingsMock).not.toHaveBeenCalled();

    // Re-enable In-App & Mobile Push only (Email remains off) -> saves for team recipient.
    click('board-notification-rule-0-deliver-in-app');
    click('save-board-section-notifications');
    await waitFor(() => {
      expect(saveBoardNotificationSettingsMock).toHaveBeenCalledTimes(1);
    });
    expect(saveBoardNotificationSettingsMock.mock.calls[0][1].rules[0]).toMatchObject({
      team_ids: ['team-1'],
      deliver_email: false,
      deliver_in_app: true,
    });
  });

  it('blocks saving an email-addresses-only rule when Email delivery is unchecked', async () => {
    await openEditor();
    click('add-board-notification-rule-button');
    click('board-notification-rule-0-emails-add');
    click('board-notification-rule-0-deliver-email');

    click('save-board-section-notifications');
    await waitFor(() => {
      expect(screen.getByTestId('board-editor-section-error-notifications')).toHaveTextContent(
        'ticketing.boards.editor.sections.notificationsDeliveryPathRequired'
      );
    });
    expect(saveBoardNotificationSettingsMock).not.toHaveBeenCalled();
  });

  it('hydrates existing extended rules including chat_channels losslessly without dirty state or rendering a chat picker', async () => {
    const priorityUuid = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const categoryUuid = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    const storedChatChannels = [
      {
        provider: 'microsoft_teams',
        channelId: '19:abc123@thread.tacv2',
        containerId: 'team-ext-1',
        displayName: 'Service Desk / Customer Triage',
      },
    ];

    getAllPrioritiesMock.mockResolvedValue([
      { priority_id: priorityUuid, priority_name: 'High', item_type: 'ticket', order_number: 2, is_from_itil_standard: false },
    ]);
    getTicketCategoriesByBoardMock.mockResolvedValue({
      categories: [
        { category_id: categoryUuid, category_name: 'Workstations', board_id: 'board-source', display_order: 1 },
      ],
      boardConfig: { category_type: 'custom', priority_type: 'custom' },
    });
    getBoardNotificationSettingsMock.mockResolvedValue({
      rules: [
        {
          rule_id: 'rule-chat-1',
          notify_on_create: false,
          notify_on_unassigned_client_reply: false,
          notify_on_customer_reply: true,
          only_when_unassigned: true,
          exclude_automated_alerts: true,
          filter_priority_ids: [priorityUuid],
          filter_category_ids: [categoryUuid],
          filter_ticket_origins: ['client_portal'],
          deliver_email: false,
          deliver_in_app: false,
          unassigned_escalation_minutes: 20,
          escalation_repeat_minutes: 10,
          escalation_max_reminders: 4,
          status_ids: ['status-new'],
          user_ids: [],
          team_ids: [],
          email_addresses: [],
          chat_channels: storedChatChannels,
          is_enabled: true,
        },
      ],
      default_watcher_user_ids: [],
    });

    await openEditor();
    await waitFor(() => {
      expect(document.getElementById('board-notification-rule-0')).toBeTruthy();
    });

    // Clean baseline after loading categories + notification rules (no false dirty state).
    expect(screen.queryByText('ticketing.boards.editor.unsavedBanner')).toBeNull();
    // No Chat Channels picker UI rendered in S18.
    expect(document.body.textContent).not.toContain('19:abc123@thread.tacv2');
    expect(document.body.textContent).not.toContain('Service Desk / Customer Triage');

    // Summary pills are visible on load while collapsed.
    const pills = screen.getByTestId('board-notification-rule-0-filter-pills');
    expect(pills).toHaveTextContent('High');
    expect(pills).toHaveTextContent('Workstations');
    expect(pills).toHaveTextContent('origin.clientPortal');
    expect(pills.textContent).not.toContain(priorityUuid);
    expect(pills.textContent).not.toContain(categoryUuid);

    // Toggle a field so notifications becomes dirty and save; preserved chat_channels round-trips intact
    // even with deliver_email=false, deliver_in_app=false, and no user/team/email recipients.
    click('board-notification-rule-0-create');
    click('save-board-section-notifications');

    await waitFor(() => {
      expect(saveBoardNotificationSettingsMock).toHaveBeenCalledTimes(1);
    });
    expect(saveBoardNotificationSettingsMock.mock.calls[0][1].rules[0]).toEqual({
      rule_id: 'rule-chat-1',
      notify_on_create: true,
      notify_on_unassigned_client_reply: false,
      notify_on_customer_reply: true,
      only_when_unassigned: true,
      exclude_automated_alerts: true,
      filter_priority_ids: [priorityUuid],
      filter_category_ids: [categoryUuid],
      filter_ticket_origins: ['client_portal'],
      deliver_email: false,
      deliver_in_app: false,
      unassigned_escalation_minutes: 20,
      escalation_repeat_minutes: 10,
      escalation_max_reminders: 4,
      status_ids: ['status-new'],
      user_ids: [],
      team_ids: [],
      email_addresses: [],
      chat_channels: storedChatChannels,
      is_enabled: true,
    });
  });

  it('shows the categories-after-save note when creating a new unsaved board', async () => {
    renderBoardsSettings();
    await waitFor(() => {
      expect(document.querySelector('[id^="board-row-"]')).toBeTruthy();
    });
    click('add-board-button');
    expandSection('notifications');
    click('add-board-notification-rule-button');
    click('board-notification-rule-0-filters-toggle');

    expect(
      screen.getByText('ticketing.boards.editor.sections.notificationsFilterNoCategoriesUnsaved')
    ).toBeInTheDocument();
  });

  describe('creating a board by copying statuses', () => {
    const SOURCE_IDS = ['status-new', 'status-done'];

    const startCopyCreateWithStatusRule = async () => {
      getBoardTicketStatusesMock.mockImplementation(async (boardId: string) => {
        // Real calls cross the network; a macrotask hop keeps the editor's loading flags from
        // being batched away so the dirty baseline is re-captured like in the browser.
        await new Promise((resolve) => setTimeout(resolve, 0));
        return boardId === 'board-created'
          ? [
              { status_id: 'created-new', name: 'New', is_closed: false, is_default: true, order_number: 10 },
              { status_id: 'created-done', name: 'Done', is_closed: true, is_default: false, order_number: 20 },
            ]
          : [
              { status_id: 'status-new', name: 'New', is_closed: false, is_default: true, order_number: 10 },
              { status_id: 'status-done', name: 'Done', is_closed: true, is_default: false, order_number: 20 },
            ];
      });
      createBoardMock.mockResolvedValue({ board_id: 'board-created', board_name: 'Fresh' });
      renderBoardsSettings();
      await waitFor(() => {
        expect(document.querySelector('[id^="board-row-"]')).toBeTruthy();
      });
      click('add-board-button');
      await waitFor(() => {
        expect(document.getElementById('board_name')).toBeTruthy();
      });
      fireEvent.change(document.getElementById('board_name')!, { target: { value: 'Fresh' } });
      if (!findById('copy-ticket-statuses-select')) expandSection('statuses');
      fireEvent.change(findById('copy-ticket-statuses-select')!, { target: { value: 'board-source' } });
      await waitFor(() => {
        expect(getBoardTicketStatusesMock).toHaveBeenCalledWith('board-source');
      });
      if (!findById('add-board-notification-rule-button')) expandSection('notifications');
      click('add-board-notification-rule-button');
      click('board-notification-rule-0-create');
      await waitFor(() => {
        expect(findById('board-notification-rule-0-status-status-done')).toBeTruthy();
      });
      click('board-notification-rule-0-status-status-done');
      click('board-notification-rule-0-recipients-pick-user');
    };

    const savedStatusIds = () =>
      saveBoardNotificationSettingsMock.mock.calls.flatMap(([, input]: any) =>
        input.rules.flatMap((rule: any) => rule.status_ids)
      );

    it('remaps rule status ids to the created board before saving notifications', async () => {
      await startCopyCreateWithStatusRule();
      click('save-board-button');

      await waitFor(() => {
        expect(saveBoardNotificationSettingsMock).toHaveBeenCalledTimes(1);
      });
      const [boardId, payload] = saveBoardNotificationSettingsMock.mock.calls[0];
      expect(boardId).toBe('board-created');
      expect(payload.rules).toHaveLength(1);
      expect(payload.rules[0].status_ids).toEqual(['created-done']);
      expect(savedStatusIds()).not.toEqual(expect.arrayContaining(SOURCE_IDS));
      expect(screen.queryByTestId('board-editor-section-error-notifications')).toBeNull();
    });

    it('reloads the created board after a failed notification save and never resends source ids or re-creates', async () => {
      let resolveReloadedSettings!: (settings: { rules: any[]; default_watcher_user_ids: string[] }) => void;
      saveBoardNotificationSettingsMock
        .mockResolvedValueOnce({ actionError: 'boom' })
        .mockImplementation(async (_id: string, input: any) => input);
      getBoardNotificationSettingsMock.mockImplementationOnce(
        () => new Promise((resolve) => { resolveReloadedSettings = resolve; })
      );
      await startCopyCreateWithStatusRule();
      await waitFor(() => expect(screen.getByTestId('save-board-button')).toBeEnabled());
      click('save-board-button');

      await waitFor(() => {
        expect(getBoardTicketStatusesMock).toHaveBeenCalledWith('board-created');
        expect(getBoardNotificationSettingsMock).toHaveBeenCalledWith('board-created');
      });
      expect(createBoardMock).toHaveBeenCalledTimes(1);
      expect(screen.getByTestId('save-board-button')).toBeDisabled();

      await act(async () => {
        resolveReloadedSettings({ rules: [], default_watcher_user_ids: [] });
      });
      await waitFor(() => {
        expect(screen.getByTestId('board-editor-section-error-notifications')).toHaveTextContent('boom');
      });
      await waitFor(() => {
        expect(screen.getByTestId('save-board-button')).toBeEnabled();
        expect(document.getElementById('board-notification-rule-0')).toBeNull();
      });
      // Retry against the reloaded board state and its newly-created status ids.
      click('add-board-notification-rule-button');
      click('board-notification-rule-0-create');
      await waitFor(() => {
        expect(findById('board-notification-rule-0-status-created-done')).toBeTruthy();
      });
      expect(findById('board-notification-rule-0-status-status-done')).toBeNull();
      click('board-notification-rule-0-status-created-done');
      click('board-notification-rule-0-recipients-pick-user');
      click('save-board-button');

      await waitFor(() => {
        expect(saveBoardNotificationSettingsMock).toHaveBeenCalledTimes(2);
      });
      expect(createBoardMock).toHaveBeenCalledTimes(1);
      expect(updateBoardMock).toHaveBeenCalledWith('board-created', expect.objectContaining({
        ticket_statuses: expect.arrayContaining([expect.objectContaining({ status_id: 'created-new' })]),
      }));
      const updateStatuses = updateBoardMock.mock.calls[0][1].ticket_statuses.map((s: any) => s.status_id);
      expect(updateStatuses).not.toEqual(expect.arrayContaining(SOURCE_IDS));
      const retryIds = saveBoardNotificationSettingsMock.mock.calls[1][1].rules.flatMap((r: any) => r.status_ids);
      expect(retryIds).toEqual(['created-done']);
    });
  });
});
