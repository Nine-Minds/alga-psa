// @vitest-environment jsdom

import fs from 'node:fs';
import path from 'node:path';
import React from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, waitFor } from '@testing-library/react';
import { SchedulingCallbackProvider, StopwatchContextProvider, type CommentTimeLogFieldsProps } from '@alga-psa/ui/context';
import TicketConversation from './TicketConversation';
import { TicketDataSourceProvider } from './TicketDataSourceContext';
import { nativeTicketDataSource } from '../../lib/nativeTicketDataSource';
import { TicketNotificationDefaultsProvider } from '../../lib/notificationSuppressionDefaults';
import { composeTicketDataSource, NATIVE_TICKET_CAPABILITIES } from '../../lib/ticketDataSource';

type TicketConversationProps = React.ComponentProps<typeof TicketConversation>;

vi.mock('next/dynamic', () => ({
  default: () => () => null,
}));

vi.mock('@alga-psa/ui/lib/i18n/client', () => ({
  useTranslation: () => ({
    t: (_key: string, fallback?: string | Record<string, unknown>) => {
      // Mirror i18next's t(key, options) form where options carries defaultValue.
      if (fallback && typeof fallback === 'object') {
        fallback = typeof fallback.defaultValue === 'string' ? fallback.defaultValue : undefined;
      }
      return typeof fallback === 'string' ? fallback : _key;
    },
  }),
}));

vi.mock('@alga-psa/ui/components/Switch', () => ({
  Switch: ({ checked, onCheckedChange, ...props }: any) => (
    <input
      type="checkbox"
      checked={checked}
      onChange={(event) => onCheckedChange?.(event.currentTarget.checked)}
      {...props}
    />
  ),
}));

vi.mock('@alga-psa/ui/components/Label', () => ({
  Label: ({ children, ...props }: any) => <label {...props}>{children}</label>,
}));

// A real (but select-backed) CustomSelect: lets tests pick a status by value
// and read `disabled` the same way the real design-system component exposes it.
vi.mock('@alga-psa/ui/components/CustomSelect', () => ({
  __esModule: true,
  default: ({ id, value, options, onValueChange, disabled }: {
    id?: string;
    value?: string | null;
    options: Array<{ value: string; label: string }>;
    onValueChange: (value: string) => void;
    disabled?: boolean;
  }) => (
    <select
      id={id}
      disabled={disabled}
      value={value ?? ''}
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

vi.mock('@alga-psa/ui/components/DateTimePicker', () => ({
  DateTimePicker: ({ id }: { id?: string }) => <input id={id} data-testid="datetimepicker" readOnly />,
}));

vi.mock('@alga-psa/ui/components/CustomTabs', () => ({
  default: ({ tabs, extraContent }: any) => (
    <div>
      {extraContent}
      <div>{tabs[0]?.content}</div>
    </div>
  ),
}));

vi.mock('@alga-psa/ui/components/Button', () => ({
  Button: ({ children, ...props }: any) => <button {...props}>{children}</button>,
}));

vi.mock('@alga-psa/ui/components/ConfirmationDialog', () => ({
  ConfirmationDialog: () => null,
}));

vi.mock('@alga-psa/ui/components/UserAvatar', () => ({
  default: () => null,
}));

vi.mock('@alga-psa/ui/ui-reflection/withDataAutomationId', () => ({
  withDataAutomationId: ({ id }: { id?: string }) => ({ id }),
}));

vi.mock('@alga-psa/ui/ui-reflection/ReflectionContainer', () => ({
  ReflectionContainer: ({ children }: any) => <div>{children}</div>,
}));

vi.mock('@alga-psa/user-composition/actions', () => ({
  getContactAvatarUrlAction: vi.fn(),
  getUserContactId: vi.fn(),
  searchUsersForMentions: vi.fn(),
}));

vi.mock('@alga-psa/documents/actions/documentActions', () => ({
  uploadDocument: vi.fn(),
}));

vi.mock('@alga-psa/core/context/DocumentsCrossFeatureContext', () => ({
  useDocumentsCrossFeature: () => ({
    deleteDocument: vi.fn(),
  }),
}));

vi.mock('react-hot-toast', () => ({
  toast: {
    error: vi.fn(),
    success: vi.fn(),
  },
}));

vi.mock('@alga-psa/ui/lib/errorHandling', () => ({
  isActionPermissionError: () => false,
}));

// Co-managed audiences: `null` (the default here) is the legacy Internal-toggle
// composer every other case in this file exercises.
const audienceState = vi.hoisted(() => ({ audiences: null as readonly string[] | null }));

vi.mock('./CommentAudienceControl', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./CommentAudienceControl')>()),
  useComposerAudiences: () => audienceState.audiences,
  useDefaultComposerAudience: () => null,
  CommentAudienceSelect: ({ id, audiences, value, onChange }: {
    id: string;
    audiences: readonly string[];
    value: string | null;
    onChange: (audience: string) => void;
  }) => (
    <select id={id} value={value ?? ''} onChange={(event) => onChange(event.target.value)}>
      {audiences.map((audience) => (
        <option key={audience} value={audience}>{audience}</option>
      ))}
    </select>
  ),
}));

vi.mock('../../actions/comment-actions/clipboardImageDraftActions', () => ({
  deleteDraftClipboardImages: vi.fn(),
}));

vi.mock('./CommentItem', () => ({
  default: ({ conversation }: any) => (
    <div data-testid="comment-item">{conversation.comment_id}</div>
  ),
}));

const localStorageState = new Map<string, string>();
const localStorageMock = {
  getItem: (key: string) => localStorageState.get(key) ?? null,
  setItem: (key: string, value: string) => {
    localStorageState.set(key, value);
  },
  removeItem: (key: string) => {
    localStorageState.delete(key);
  },
  clear: () => {
    localStorageState.clear();
  },
};

const statusAfterPostingOptions = [
  { value: 'status-in-progress', label: 'In Progress', is_closed: false },
  { value: 'status-waiting', label: 'Waiting on Customer', is_closed: false },
  { value: 'status-closed', label: 'Closed', is_closed: true },
];

// Stands in for a data source whose comment writer takes the message and nothing
// else (the co-managed shared conversation); everything else stays native.
const statuslessCommentDataSource = composeTicketDataSource(nativeTicketDataSource, {
  capabilities: { ...NATIVE_TICKET_CAPABILITIES, commentStatusChange: false },
});

const defaultProps: TicketConversationProps = {
  id: 'ticket-conversation',
  ticket: { ticket_id: 'ticket-1', tenant: 'tenant-1' } as any,
  conversations: [],
  documents: [],
  userMap: {},
  contactMap: {},
  currentUser: { id: 'user-1' },
  activeTab: 'all-comments',
  isEditing: false,
  currentComment: null,
  editorKey: 1,
  onNewCommentContentChange: vi.fn(),
  onAddNewComment: vi.fn().mockResolvedValue(true),
  onTabChange: vi.fn(),
  onEdit: vi.fn(),
  onSave: vi.fn(),
  onClose: vi.fn(),
  onDelete: vi.fn(),
  onContentChange: vi.fn(),
  statusAfterPostingOptions,
};

function renderConversation(overrides: Partial<TicketConversationProps> = {}) {
  return render(
    <TicketConversation
      {...defaultProps}
      {...overrides}
    />
  );
}

// Mirrors the sentinel the composer uses for "Do not change status".
const NO_STATUS_CHANGE = '__no_status_change__';
const SELECT_ID = '#ticket-conversation-status-after-posting-select';
const RESOLUTION_TOGGLE_ID = '#ticket-conversation-resolution-toggle';
const SCHEDULE_TOGGLE_ID = '#ticket-conversation-schedule-toggle';
const SUPPRESSION_TESTID = 'ticket-conversation-status-after-posting-suppression-control';

describe('TicketConversation status-after-posting picker', () => {
  beforeEach(() => {
    audienceState.audiences = null;
    localStorageState.clear();
    Object.defineProperty(window, 'localStorage', {
      value: localStorageMock,
      configurable: true,
    });
    Object.defineProperty(window, 'IntersectionObserver', {
      value: class {
        observe = vi.fn();
        unobserve = vi.fn();
        disconnect = vi.fn();
        takeRecords = vi.fn(() => []);
        constructor(_callback: IntersectionObserverCallback, _options?: IntersectionObserverInit) {}
      },
      configurable: true,
    });
    vi.clearAllMocks();
  });

  it('is visible for a plain (non-resolution) comment in the MSP portal and lists open and closed statuses, minus the current one', () => {
    const { container } = renderConversation();
    fireEvent.click(container.querySelector('#ticket-conversation-show-comment-editor-btn')!);

    const select = container.querySelector<HTMLSelectElement>(SELECT_ID);
    expect(select).not.toBeNull();
    const optionValues = Array.from(select!.options).map((option) => option.value);
    expect(optionValues).toEqual(
      expect.arrayContaining(['status-in-progress', 'status-waiting', 'status-closed'])
    );
    // "Do not change status" sentinel is the default selection.
    expect(select!.value).not.toBe('status-in-progress');
  });

  it.each([false, true])('clears scheduling when switching to Internal (audience composer=%s)', async (useAudiences) => {
    if (useAudiences) audienceState.audiences = ['requester', 'organization_private'];
    const onAddNewComment = vi.fn().mockResolvedValue(true);
    const { container } = renderConversation({ onAddNewComment });
    fireEvent.click(container.querySelector('#ticket-conversation-show-comment-editor-btn')!);
    const changeVisibility = (internal: boolean) => {
      if (useAudiences) {
        fireEvent.change(container.querySelector('#ticket-conversation-audience-select')!, {
          target: { value: internal ? 'organization_private' : 'requester' },
        });
      } else {
        fireEvent.click(container.querySelector('#ticket-conversation-internal-toggle')!);
      }
    };
    if (useAudiences) changeVisibility(false);
    fireEvent.click(container.querySelector(SCHEDULE_TOGGLE_ID)!);
    expect(container.querySelector<HTMLSelectElement>(SELECT_ID)!.disabled).toBe(true);

    changeVisibility(true);
    expect(container.querySelector(SCHEDULE_TOGGLE_ID)).toBeNull();
    expect(container.querySelector<HTMLSelectElement>(SELECT_ID)!.disabled).toBe(false);
    const submit = container.querySelector<HTMLButtonElement>('#ticket-conversation-add-comment-btn')!;
    expect(submit.disabled).toBe(false);
    expect(submit.textContent).toBe('Add comment');

    changeVisibility(false);
    expect(container.querySelector<HTMLInputElement>(SCHEDULE_TOGGLE_ID)!.checked).toBe(false);
    changeVisibility(true);
    fireEvent.change(container.querySelector(SELECT_ID)!, { target: { value: 'status-waiting' } });
    fireEvent.click(submit);
    await waitFor(() => expect(onAddNewComment).toHaveBeenCalledTimes(1));
    expect(onAddNewComment.mock.calls[0][0]).toBe(true);
    expect(onAddNewComment.mock.calls[0][2]).toBe('status-waiting');
    expect(onAddNewComment.mock.calls[0][4]).toBeNull();
  });

  it('is hidden in the client portal (hideInternalTab)', () => {
    const { container } = renderConversation({ hideInternalTab: true });
    fireEvent.click(container.querySelector('#ticket-conversation-show-comment-editor-btn')!);

    expect(container.querySelector(SELECT_ID)).toBeNull();
  });

  // The co-managed shared-ticket screen writes its comments through the shared
  // conversation, which posts the message to the owning tenant and carries
  // nothing else — no status can ride with it. There the picker must be absent,
  // not offered and silently dropped.
  it('is absent when the data source cannot carry a status with the comment', () => {
    const { container } = render(
      <TicketDataSourceProvider dataSource={statuslessCommentDataSource}>
        <TicketConversation {...defaultProps} />
      </TicketDataSourceProvider>
    );
    fireEvent.click(container.querySelector('#ticket-conversation-show-comment-editor-btn')!);

    expect(container.querySelector(SELECT_ID)).toBeNull();
    expect(container.querySelectorAll(`[data-testid="${SUPPRESSION_TESTID}"]`)).toHaveLength(0);
  });

  it('passes the chosen open status through onAddNewComment on submit', async () => {
    const onAddNewComment = vi.fn().mockResolvedValue(true);
    const { container } = renderConversation({ onAddNewComment });
    fireEvent.click(container.querySelector('#ticket-conversation-show-comment-editor-btn')!);

    const select = container.querySelector<HTMLSelectElement>(SELECT_ID)!;
    fireEvent.change(select, { target: { value: 'status-in-progress' } });

    fireEvent.click(container.querySelector('#ticket-conversation-add-comment-btn')!);

    await waitFor(() => expect(onAddNewComment).toHaveBeenCalledTimes(1));
    expect(onAddNewComment.mock.calls[0][2]).toBe('status-in-progress');
  });

  it.each([false, true])('honors public open-status suppression with tenant default=%s', async (dontNotifyCustomer) => {
    const onAddNewComment = vi.fn().mockResolvedValue(true);
    const { container, queryByTestId } = render(
      <TicketNotificationDefaultsProvider dontNotifyCustomer={dontNotifyCustomer}>
        <TicketConversation {...defaultProps} onAddNewComment={onAddNewComment} />
      </TicketNotificationDefaultsProvider>
    );
    fireEvent.click(container.querySelector('#ticket-conversation-show-comment-editor-btn')!);
    fireEvent.change(container.querySelector(SELECT_ID)!, { target: { value: 'status-waiting' } });
    expect(queryByTestId(SUPPRESSION_TESTID)).not.toBeNull();
    fireEvent.click(container.querySelector('#ticket-conversation-add-comment-btn')!);

    await waitFor(() => expect(onAddNewComment).toHaveBeenCalledTimes(1));
    expect(onAddNewComment.mock.calls[0].slice(0, 4)).toEqual([
      false, false, 'status-waiting',
      { suppressContactNotifications: dontNotifyCustomer, suppressInternalNotifications: false },
    ]);
  });

  it('applies a late notification default only after closing the composer', async () => {
    let resolveDefault!: (value: boolean) => void;
    const dontNotifyCustomer = new Promise<boolean>((resolve) => { resolveDefault = resolve; });
    const onAddNewComment = vi.fn().mockResolvedValue(false);
    const { container } = render(
      <TicketNotificationDefaultsProvider dontNotifyCustomer={dontNotifyCustomer}>
        <TicketConversation {...defaultProps} onAddNewComment={onAddNewComment} />
      </TicketNotificationDefaultsProvider>
    );
    await act(async () => { resolveDefault(true); });

    async function submitPublicComment() {
      fireEvent.click(container.querySelector('#ticket-conversation-show-comment-editor-btn')!);
      fireEvent.change(container.querySelector(SELECT_ID)!, { target: { value: 'status-waiting' } });
      await act(async () => { fireEvent.click(container.querySelector('#ticket-conversation-add-comment-btn')!); });
    }
    await submitPublicComment();
    expect(onAddNewComment.mock.calls[0]?.slice(0, 4)).toEqual([
      false, false, 'status-waiting',
      { suppressContactNotifications: false, suppressInternalNotifications: false },
    ]);

    await act(async () => { fireEvent.click(container.querySelector('#ticket-conversation-cancel-comment-btn')!); });
    await submitPublicComment();
    expect(onAddNewComment.mock.calls[1]?.slice(0, 4)).toEqual([
      false, false, 'status-waiting',
      { suppressContactNotifications: true, suppressInternalNotifications: false },
    ]);
  });

  it('preserves suppression choices when switching to a public reply', async () => {
    const onAddNewComment = vi.fn().mockResolvedValue(true);
    const { container, queryByTestId } = renderConversation({ onAddNewComment });
    fireEvent.click(container.querySelector('#ticket-conversation-show-comment-editor-btn')!);
    fireEvent.click(container.querySelector('#ticket-conversation-internal-toggle')!);
    fireEvent.change(container.querySelector(SELECT_ID)!, { target: { value: 'status-waiting' } });
    fireEvent.click(container.querySelector('#ticket-conversation-status-after-posting-suppression-suppress-contact-notifications')!);
    fireEvent.click(container.querySelector('#ticket-conversation-status-after-posting-suppression-suppress-internal-notifications')!);
    fireEvent.click(container.querySelector('#ticket-conversation-internal-toggle')!);
    expect(queryByTestId(SUPPRESSION_TESTID)).not.toBeNull();
    fireEvent.click(container.querySelector('#ticket-conversation-add-comment-btn')!);

    await waitFor(() => expect(onAddNewComment).toHaveBeenCalledTimes(1));
    expect(onAddNewComment.mock.calls[0].slice(0, 4)).toEqual([
      false, false, 'status-waiting',
      { suppressContactNotifications: true, suppressInternalNotifications: true },
    ]);
  });

  it.each([false, true])('preserves notification choices and resets them after submit (internal=%s)', async (isInternal) => {
    const onAddNewComment = vi.fn().mockResolvedValue(true);
    const { container } = renderConversation({ onAddNewComment });
    fireEvent.click(container.querySelector('#ticket-conversation-show-comment-editor-btn')!);
    if (isInternal) fireEvent.click(container.querySelector('#ticket-conversation-internal-toggle')!);
    fireEvent.change(container.querySelector(SELECT_ID)!, { target: { value: 'status-waiting' } });
    fireEvent.click(container.querySelector('#ticket-conversation-status-after-posting-suppression-suppress-contact-notifications')!);
    fireEvent.click(container.querySelector('#ticket-conversation-status-after-posting-suppression-suppress-internal-notifications')!);
    fireEvent.click(container.querySelector('#ticket-conversation-add-comment-btn')!);

    await waitFor(() => expect(onAddNewComment).toHaveBeenCalledTimes(1));
    expect(onAddNewComment.mock.calls[0].slice(0, 4)).toEqual([
      isInternal, false, 'status-waiting',
      { suppressContactNotifications: true, suppressInternalNotifications: true },
    ]);
    fireEvent.click(container.querySelector('#ticket-conversation-show-comment-editor-btn')!);
    if (isInternal) fireEvent.click(container.querySelector('#ticket-conversation-internal-toggle')!);
    fireEvent.change(container.querySelector(SELECT_ID)!, { target: { value: 'status-waiting' } });
    expect(container.querySelector<HTMLInputElement>('#ticket-conversation-status-after-posting-suppression-suppress-contact-notifications')!.checked).toBe(false);
  });

  it('resets the picker after a successful submit', async () => {
    const onAddNewComment = vi.fn().mockResolvedValue(true);
    const { container } = renderConversation({ onAddNewComment });
    fireEvent.click(container.querySelector('#ticket-conversation-show-comment-editor-btn')!);

    const select = () => container.querySelector<HTMLSelectElement>(SELECT_ID)!;
    fireEvent.change(select(), { target: { value: 'status-waiting' } });
    expect(select().value).toBe('status-waiting');

    fireEvent.click(container.querySelector('#ticket-conversation-add-comment-btn')!);
    await waitFor(() => expect(container.querySelector('#ticket-conversation-add-comment-btn')).toBeNull());

    fireEvent.click(container.querySelector('#ticket-conversation-show-comment-editor-btn')!);
    expect(select().value).not.toBe('status-waiting');
  });

  it('auto-enables the resolution toggle when a closed status is selected', () => {
    const { container } = renderConversation();
    fireEvent.click(container.querySelector('#ticket-conversation-show-comment-editor-btn')!);

    const resolutionToggle = container.querySelector<HTMLInputElement>(RESOLUTION_TOGGLE_ID)!;
    expect(resolutionToggle.checked).toBe(false);

    const select = container.querySelector<HTMLSelectElement>(SELECT_ID)!;
    fireEvent.change(select, { target: { value: 'status-closed' } });

    expect(resolutionToggle.checked).toBe(true);
  });

  it('clears a closed selection when resolution is turned back off', () => {
    const { container } = renderConversation();
    fireEvent.click(container.querySelector('#ticket-conversation-show-comment-editor-btn')!);

    const select = container.querySelector<HTMLSelectElement>(SELECT_ID)!;
    fireEvent.change(select, { target: { value: 'status-closed' } });
    expect(select.value).toBe('status-closed');

    const resolutionToggle = container.querySelector<HTMLInputElement>(RESOLUTION_TOGGLE_ID)!;
    fireEvent.click(resolutionToggle);
    expect(resolutionToggle.checked).toBe(false);
    expect(select.value).not.toBe('status-closed');
  });

  it('is disabled while the Schedule toggle is on, and drops a pick made before it', () => {
    const { container } = renderConversation();
    fireEvent.click(container.querySelector('#ticket-conversation-show-comment-editor-btn')!);

    const select = container.querySelector<HTMLSelectElement>(SELECT_ID)!;
    fireEvent.change(select, { target: { value: 'status-waiting' } });
    expect(select.value).toBe('status-waiting');

    const scheduleToggle = container.querySelector<HTMLInputElement>(SCHEDULE_TOGGLE_ID)!;
    fireEvent.click(scheduleToggle);

    expect(select.disabled).toBe(true);
    // A scheduled comment publishes later, so the status cannot ride with it:
    // the pick is dropped, never left greyed out and silently ignored at submit.
    expect(select.value).not.toBe('status-waiting');
  });

  // The composer tab effect flips the resolution toggle off on its own; a
  // closed pick (which only reaches the server through the resolution-close
  // path) must not survive that, or the submit would drop it silently.
  it('clears a closed pick when a composer tab change turns resolution off', () => {
    const { container, rerender } = renderConversation();
    fireEvent.click(container.querySelector('#ticket-conversation-show-comment-editor-btn')!);

    const select = () => container.querySelector<HTMLSelectElement>(SELECT_ID)!;
    fireEvent.change(select(), { target: { value: 'status-closed' } });
    expect(select().value).toBe('status-closed');

    rerender(<TicketConversation {...defaultProps} activeTab="internal" />);

    expect(container.querySelector<HTMLInputElement>(RESOLUTION_TOGGLE_ID)!.checked).toBe(false);
    expect(select().value).not.toBe('status-closed');
  });

  it('keeps an open pick across a composer tab change', () => {
    const { container, rerender } = renderConversation();
    fireEvent.click(container.querySelector('#ticket-conversation-show-comment-editor-btn')!);

    const select = () => container.querySelector<HTMLSelectElement>(SELECT_ID)!;
    fireEvent.change(select(), { target: { value: 'status-waiting' } });

    rerender(<TicketConversation {...defaultProps} activeTab="internal" />);

    expect(select().value).toBe('status-waiting');
  });

  it('shows exactly one suppression control for every selected status', () => {
    const { container } = renderConversation();
    fireEvent.click(container.querySelector('#ticket-conversation-show-comment-editor-btn')!);

    const select = container.querySelector<HTMLSelectElement>(SELECT_ID)!;
    const controls = () => container.querySelectorAll(`[data-testid="${SUPPRESSION_TESTID}"]`);
    expect(controls()).toHaveLength(0);

    // Public comment + open status: the checkbox governs the comment email.
    fireEvent.change(select, { target: { value: 'status-waiting' } });
    expect(controls()).toHaveLength(1);

    fireEvent.change(select, { target: { value: 'status-closed' } });
    expect(controls()).toHaveLength(1);

    // Internal note + open status: no comment email goes out, so the checkbox
    // governs the status-change email as it does from the ticket info panel.
    fireEvent.change(select, { target: { value: 'status-waiting' } });
    fireEvent.click(container.querySelector<HTMLInputElement>('#ticket-conversation-internal-toggle')!);
    expect(controls()).toHaveLength(1);
  });

  // A pick can outlive the board it was made on: the ticket can be moved to
  // another board from the info panel, or a remote update can land one, while
  // the draft stays open and the composer keeps its selection. The stale id
  // must not ride along — the server refuses a status from another board inside
  // the comment's own transaction, which would take the comment down with it.
  it('drops a pick the options no longer offer and submits the comment without a status', async () => {
    const onAddNewComment = vi.fn().mockResolvedValue(true);
    const { container, rerender } = renderConversation({ onAddNewComment });
    fireEvent.click(container.querySelector('#ticket-conversation-show-comment-editor-btn')!);

    const select = () => container.querySelector<HTMLSelectElement>(SELECT_ID)!;
    fireEvent.change(select(), { target: { value: 'status-waiting' } });
    expect(select().value).toBe('status-waiting');

    rerender(
      <TicketConversation
        {...defaultProps}
        onAddNewComment={onAddNewComment}
        statusAfterPostingOptions={[{ value: 'board-b-triage', label: 'Triage', is_closed: false }]}
      />
    );

    expect(select().value).toBe(NO_STATUS_CHANGE);

    fireEvent.click(container.querySelector('#ticket-conversation-add-comment-btn')!);
    await waitFor(() => expect(onAddNewComment).toHaveBeenCalledTimes(1));
    expect(onAddNewComment.mock.calls[0][2]).toBeNull();
  });

  // The picker empties outright while status_id is frozen by a live-edit
  // conflict or locked by a sync_updates bundle master. A pick made a moment
  // before must not become the back door that writes the status anyway.
  it('drops a closed pick, and its suppression control, when the picker loses its options', async () => {
    const onAddNewComment = vi.fn().mockResolvedValue(true);
    const { container, rerender } = renderConversation({ onAddNewComment });
    fireEvent.click(container.querySelector('#ticket-conversation-show-comment-editor-btn')!);

    const select = () => container.querySelector<HTMLSelectElement>(SELECT_ID)!;
    fireEvent.change(select(), { target: { value: 'status-closed' } });
    expect(container.querySelectorAll(`[data-testid="${SUPPRESSION_TESTID}"]`)).toHaveLength(1);

    rerender(
      <TicketConversation
        {...defaultProps}
        onAddNewComment={onAddNewComment}
        statusAfterPostingOptions={[]}
      />
    );

    expect(select().disabled).toBe(true);
    expect(select().value).toBe(NO_STATUS_CHANGE);
    expect(container.querySelectorAll(`[data-testid="${SUPPRESSION_TESTID}"]`)).toHaveLength(0);

    fireEvent.click(container.querySelector('#ticket-conversation-add-comment-btn')!);
    await waitFor(() => expect(onAddNewComment).toHaveBeenCalledTimes(1));
    expect(onAddNewComment.mock.calls[0][2]).toBeNull();
    expect(onAddNewComment.mock.calls[0][3]).toBeUndefined();
  });

  // A `shared_it` message is written to the co-managed shared thread, not this
  // ticket's own comment seam, so no status can ride with it. Picking a status
  // narrows the audience to the native ones, exactly as resolution does.
  it('narrows the audience choice to the native ones once a status is picked', () => {
    audienceState.audiences = ['requester', 'organization_private', 'shared_it'];
    const { container } = renderConversation();
    fireEvent.click(container.querySelector('#ticket-conversation-show-comment-editor-btn')!);

    const audienceOptions = () => Array.from(
      container.querySelector<HTMLSelectElement>('#ticket-conversation-audience-select')!.options
    ).map((option) => option.value);
    expect(audienceOptions()).toContain('shared_it');

    fireEvent.change(container.querySelector<HTMLSelectElement>(SELECT_ID)!, {
      target: { value: 'status-waiting' },
    });

    expect(audienceOptions()).not.toContain('shared_it');
    expect(audienceOptions()).toEqual(expect.arrayContaining(['requester', 'organization_private']));
  });
});

// The options themselves are built in TicketDetails and shared with the bento
// composer, so the picker can only ever offer a status the screen would let
// this agent write. Both status locks are pinned here because the composer is
// the one status surface that is not a plain disabled <select> on the screen.
describe('status-after-posting option source', () => {
  it('offers nothing while a bundled child or a live-edit conflict locks status_id', () => {
    const details = fs.readFileSync(path.resolve(__dirname, './TicketDetails.tsx'), 'utf8');

    expect(details).toContain(
      "if (!boardId || bundleWorkflowLocked || frozenFieldList.includes('status_id')) {",
    );
    expect(details).toContain(
      '}, [statusOptions, ticket.board_id, ticket.status_id, bundleWorkflowLocked, frozenFieldList]);',
    );
  });

  // The submit boundary resolves the pick against the picker's own options, not
  // the screen-wide statusOptions list (which carries every readable board's
  // statuses), so a status the picker has stopped offering is dropped instead of
  // sent to a server that would refuse it and roll the comment back with it.
  it('resolves a submitted pick against the picker options, not the full status list', () => {
    const details = fs.readFileSync(path.resolve(__dirname, './TicketDetails.tsx'), 'utf8');

    expect(details).toContain(
      '? statusAfterPostingOptions.find((option) => option.value === statusAfterPostingId)',
    );
    expect(details).not.toContain(
      '? statusOptions.find((option) => option.value === statusAfterPostingId)',
    );
  });
});
/** Scheduling's fields, reduced to what the composer sees of them. */
function withScheduling(children: React.ReactNode, stopwatch: Record<string, unknown> = {}) {
  return (
    <SchedulingCallbackProvider value={{
      renderCommentTimeLog: (props: CommentTimeLogFieldsProps) => (
        <div data-testid="time-fields" data-session={props.stopwatchSession?.session_id ?? ''} data-suggested={props.getSuggestedMinutes?.()}>
          <button type="button" data-testid="time-suggested" onClick={() => props.onChange({ value: TIME, isValid: true, isSuggested: true })} />
          <button type="button" data-testid="time-valid" onClick={() => props.onChange({ value: TIME, isValid: true })} />
          <button type="button" data-testid="time-invalid" onClick={() => props.onChange({ value: { durationMinutes: 0 }, isValid: false })} />
        </div>
      ),
    } as any}>
      <StopwatchContextProvider value={{ session: null, refresh: vi.fn(), ...stopwatch } as any}>{children}</StopwatchContextProvider>
    </SchedulingCallbackProvider>
  );
}
const TIME = { durationMinutes: 15, serviceId: 'service-1', isBillable: true };

describe('TicketConversation log time', () => {
  const TOGGLE = '#ticket-conversation-log-time-toggle';
  const SEND = '#ticket-conversation-add-comment-btn';

  beforeEach(() => {
    audienceState.audiences = null;
    Object.defineProperty(window, 'localStorage', { value: localStorageMock, configurable: true });
    vi.clearAllMocks();
  });

  function open(overrides: Partial<TicketConversationProps> = {}, options: { dataSource?: any; stopwatch?: any } = {}) {
    const conversation = <TicketConversation {...defaultProps} canLogTimeWithComment {...overrides} />;
    const view = render(withScheduling(
      options.dataSource
        ? <TicketDataSourceProvider dataSource={options.dataSource}>{conversation}</TicketDataSourceProvider>
        : conversation,
      options.stopwatch,
    ));
    const button = view.container.querySelector('#ticket-conversation-show-comment-editor-btn');
    if (button) fireEvent.click(button);
    return view;
  }

  it('sits beside the status select as a tinted button, and opens on its own row with its remove button', () => {
    const { container, getByTestId } = open();
    const toggle = container.querySelector(TOGGLE)!;
    expect(toggle.getAttribute('variant')).toBe('soft');
    expect(toggle.previousElementSibling!.contains(container.querySelector(SELECT_ID))).toBe(true);

    fireEvent.click(toggle);
    const panel = container.querySelector('#ticket-conversation-log-time-panel')!;
    expect(panel.contains(container.querySelector(SELECT_ID))).toBe(false);
    expect(panel.contains(getByTestId('time-fields'))).toBe(true);
    expect(container.querySelector('#ticket-conversation-log-time-remove')!.parentElement).toBe(panel);
    expect(panel.className).not.toContain('flex-wrap');
  });

  it('is still offered where no status can be picked', () => {
    const { container } = open({}, { dataSource: statuslessCommentDataSource });
    expect(container.querySelector(SELECT_ID)).toBeNull();
    expect(container.querySelectorAll(TOGGLE)).toHaveLength(1);
  });

  it('hands the suggested minutes to the fields and says where they come from until they are changed', () => {
    const { container, getByTestId } = open({ getSuggestedMinutes: () => 12 });
    fireEvent.click(container.querySelector(TOGGLE)!);
    expect(getByTestId('time-fields').dataset.suggested).toBe('12');
    fireEvent.click(getByTestId('time-suggested'));
    expect(container.querySelector('#ticket-conversation-log-time-suggested-hint')).not.toBeNull();
    fireEvent.click(getByTestId('time-valid'));
    expect(container.querySelector('#ticket-conversation-log-time-suggested-hint')).toBeNull();
  });

  it('is collapsed by default and leaves a plain comment as it was', async () => {
    const onAddNewComment = vi.fn().mockResolvedValue(true);
    const { container, queryByTestId } = open({ onAddNewComment });
    expect(container.querySelector(TOGGLE)).not.toBeNull();
    expect(queryByTestId('time-fields')).toBeNull();
    fireEvent.click(container.querySelector(SEND)!);
    await waitFor(() => expect(onAddNewComment).toHaveBeenCalledTimes(1));
    expect(onAddNewComment.mock.calls[0][7]).toBeUndefined();
  });

  it('submits the time with the comment and collapses afterwards', async () => {
    const onAddNewComment = vi.fn().mockResolvedValue(true);
    const { container, getByTestId, queryByTestId } = open({ onAddNewComment });
    fireEvent.click(container.querySelector(TOGGLE)!);
    fireEvent.click(getByTestId('time-valid'));
    fireEvent.click(container.querySelector(SEND)!);
    await waitFor(() => expect(onAddNewComment).toHaveBeenCalledTimes(1));
    expect(onAddNewComment.mock.calls[0][7]).toEqual(TIME);
    await waitFor(() => expect(queryByTestId('time-fields')).toBeNull());
  });

  it('keeps the panel after a refusal and blocks sending while it is incomplete', async () => {
    const onAddNewComment = vi.fn().mockResolvedValue(false);
    const { container, getByTestId } = open({ onAddNewComment });
    fireEvent.click(container.querySelector(TOGGLE)!);
    fireEvent.click(getByTestId('time-invalid'));
    expect(container.querySelector<HTMLButtonElement>(SEND)!.disabled).toBe(true);
    fireEvent.click(getByTestId('time-valid'));
    fireEvent.click(container.querySelector(SEND)!);
    await waitFor(() => expect(onAddNewComment).toHaveBeenCalledTimes(1));
    expect(getByTestId('time-fields')).toBeTruthy();
    // Changing their mind brings back the plain comment.
    fireEvent.click(container.querySelector('#ticket-conversation-log-time-remove')!);
    expect(container.querySelector<HTMLButtonElement>(SEND)!.disabled).toBe(false);
  });

  it('is absent without permission, in the portal, and where the source cannot carry time', () => {
    const noTime = composeTicketDataSource(nativeTicketDataSource, {
      capabilities: { ...NATIVE_TICKET_CAPABILITIES, commentTimeEntry: false },
    });
    for (const view of [
      open({ canLogTimeWithComment: false }),
      open({ hideInternalTab: true }),
      open({ readOnly: true }),
      open({}, { dataSource: noTime }),
    ]) {
      expect(view.container.querySelector(TOGGLE)).toBeNull();
      view.unmount();
    }
  });

  it('is dropped and disabled while the comment is scheduled', () => {
    const { container, getByTestId, queryByTestId } = open();
    fireEvent.click(container.querySelector(TOGGLE)!);
    fireEvent.click(getByTestId('time-valid'));
    fireEvent.click(container.querySelector(SCHEDULE_TOGGLE_ID)!);
    expect(queryByTestId('time-fields')).toBeNull();
    expect(container.querySelector<HTMLButtonElement>(TOGGLE)!.disabled).toBe(true);
  });

  it("offers the stopwatch only when it runs on this ticket", () => {
    const session = { session_id: 'session-1', work_item_type: 'ticket', work_item_id: 'ticket-1' };
    const here = open({}, { stopwatch: { session } });
    fireEvent.click(here.container.querySelector(TOGGLE)!);
    expect(here.getByTestId('time-fields').dataset.session).toBe('session-1');
    expect(here.container.querySelector('#ticket-conversation-log-time-stopwatch-hint')).not.toBeNull();
    here.unmount();

    const elsewhere = open({}, { stopwatch: { session: { ...session, work_item_id: 'ticket-2' } } });
    fireEvent.click(elsewhere.container.querySelector(TOGGLE)!);
    expect(elsewhere.getByTestId('time-fields').dataset.session).toBe('');
    expect(elsewhere.container.querySelector('#ticket-conversation-log-time-stopwatch-hint')).toBeNull();
  });

  it('narrows the audience to the native ones, as a status does', () => {
    audienceState.audiences = ['requester', 'organization_private', 'shared_it'];
    const { container } = open();
    const audiences = () => Array.from(
      container.querySelector<HTMLSelectElement>('#ticket-conversation-audience-select')!.options,
    ).map((option) => option.value);
    expect(audiences()).toContain('shared_it');
    fireEvent.click(container.querySelector(TOGGLE)!);
    expect(audiences()).not.toContain('shared_it');
  });
});
