// @vitest-environment jsdom

import React from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import TicketConversation from './TicketConversation';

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

// Select-backed so a test can drive the "status after posting" picker.
vi.mock('@alga-psa/ui/components/CustomSelect', () => ({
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
  withDataAutomationId: () => ({}),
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

const defaultProps: TicketConversationProps = {
  id: 'ticket-conversation',
  ticket: { ticket_id: 'ticket-1', tenant: 'tenant-1' } as any,
  conversations: [
    {
      comment_id: 'comment-1',
      note: 'Oldest',
      is_internal: false,
      is_resolution: false,
      created_at: '2026-05-13T09:00:00.000Z',
    } as any,
    {
      comment_id: 'comment-2',
      note: 'Newest',
      is_internal: false,
      is_resolution: false,
      created_at: '2026-05-13T10:00:00.000Z',
    } as any,
  ],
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
  statusAfterPostingOptions: [
    { value: 'status-waiting', label: 'Waiting on Customer', is_closed: false },
    { value: 'status-closed', label: 'Closed', is_closed: true },
  ],
};

function renderConversation(overrides: Partial<TicketConversationProps> = {}) {
  return render(
    <TicketConversation
      {...defaultProps}
      {...overrides}
    />
  );
}

describe('TicketConversation comment submission', () => {
  beforeEach(() => {
    localStorageMock.clear();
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

  it('submits once and stays pending until the save settles when the host tracks no submission state', async () => {
    let settle!: (success: boolean) => void;
    const onAddNewComment = vi.fn(() => new Promise<boolean>((resolve) => { settle = resolve; }));
    // Client portal host: hides the internal tab and passes no isSubmitting.
    const { container } = renderConversation({ hideInternalTab: true, onAddNewComment });

    fireEvent.click(container.querySelector('#ticket-conversation-show-comment-editor-btn')!);
    const submit = () => container.querySelector<HTMLButtonElement>('#ticket-conversation-add-comment-btn');
    fireEvent.click(submit()!);
    fireEvent.click(submit()!);

    expect(onAddNewComment).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(submit()).toBeDisabled());
    expect(container.querySelector('#ticket-conversation-cancel-comment-btn')).toBeDisabled();

    await act(async () => { settle(true); });

    await waitFor(() => expect(submit()).toBeNull());
    expect(onAddNewComment).toHaveBeenCalledTimes(1);
  });

  it.each([
    { defaultReplyInternal: undefined, activeTab: 'all-comments', hideInternalTab: false, expected: false },
    { defaultReplyInternal: false, activeTab: 'all-comments', hideInternalTab: false, expected: false },
    { defaultReplyInternal: true, activeTab: 'all-comments', hideInternalTab: false, expected: true },
    { defaultReplyInternal: true, activeTab: 'client', hideInternalTab: false, expected: false },
    { defaultReplyInternal: false, activeTab: 'internal', hideInternalTab: false, expected: true },
    { defaultReplyInternal: true, activeTab: 'resolution', hideInternalTab: false, expected: false },
    { defaultReplyInternal: true, activeTab: 'all-comments', hideInternalTab: true, expected: false },
  ])('uses the reply default without overriding explicit tabs or the portal: %j', async ({ expected, ...overrides }) => {
    const onAddNewComment = vi.fn().mockResolvedValue(true);
    const { container } = renderConversation({ ...overrides, onAddNewComment });
    fireEvent.click(container.querySelector('#ticket-conversation-show-comment-editor-btn')!);
    fireEvent.click(container.querySelector('#ticket-conversation-add-comment-btn')!);
    await waitFor(() => expect(onAddNewComment).toHaveBeenCalledTimes(1));
    expect(onAddNewComment.mock.calls[0][0]).toBe(expected);
  });

  it('allows a public override and defaults back to internal for the next new reply', async () => {
    const onAddNewComment = vi.fn().mockResolvedValue(true);
    const { container } = renderConversation({ defaultReplyInternal: true, onAddNewComment });
    const open = () => fireEvent.click(container.querySelector('#ticket-conversation-show-comment-editor-btn')!);
    const submit = () => fireEvent.click(container.querySelector('#ticket-conversation-add-comment-btn')!);
    open();
    const toggle = container.querySelector<HTMLInputElement>('#ticket-conversation-internal-toggle')!;
    expect(toggle.checked).toBe(true);
    fireEvent.click(toggle);
    submit();
    await waitFor(() => expect(container.querySelector('#ticket-conversation-add-comment-btn')).toBeNull());
    expect(onAddNewComment.mock.calls[0][0]).toBe(false);
    open();
    submit();
    await waitFor(() => expect(onAddNewComment).toHaveBeenCalledTimes(2));
    expect(onAddNewComment.mock.calls[1][0]).toBe(true);
  });

  it('does not overwrite a draft when settings finish loading, but uses the default on the next open', async () => {
    const onAddNewComment = vi.fn().mockResolvedValue(true);
    const { container, rerender } = renderConversation({ onAddNewComment });
    fireEvent.click(container.querySelector('#ticket-conversation-show-comment-editor-btn')!);
    rerender(<TicketConversation {...defaultProps} onAddNewComment={onAddNewComment} defaultReplyInternal />);
    expect(container.querySelector<HTMLInputElement>('#ticket-conversation-internal-toggle')!.checked).toBe(false);
    fireEvent.click(container.querySelector('#ticket-conversation-add-comment-btn')!);
    await waitFor(() => expect(container.querySelector('#ticket-conversation-add-comment-btn')).toBeNull());
    fireEvent.click(container.querySelector('#ticket-conversation-show-comment-editor-btn')!);
    expect(container.querySelector<HTMLInputElement>('#ticket-conversation-internal-toggle')!.checked).toBe(true);
  });

  // Submit-argument contract for the "status after posting" picker: the status
  // travels as the third argument (where the close-status used to), and the
  // suppression options ride along for every selected status.
  it('submits a public comment with the picked status and suppression choices', async () => {
    const onAddNewComment = vi.fn().mockResolvedValue(true);
    const { container } = renderConversation({ onAddNewComment });

    fireEvent.click(container.querySelector('#ticket-conversation-show-comment-editor-btn')!);
    fireEvent.change(container.querySelector<HTMLSelectElement>('#ticket-conversation-status-after-posting-select')!, {
      target: { value: 'status-waiting' },
    });
    fireEvent.click(container.querySelector('#ticket-conversation-add-comment-btn')!);

    await waitFor(() => expect(onAddNewComment).toHaveBeenCalledTimes(1));
    expect(onAddNewComment.mock.calls[0].slice(0, 6)).toEqual([
      false,
      false,
      'status-waiting',
      { suppressContactNotifications: false, suppressInternalNotifications: false },
      null,
      undefined,
    ]);
  });

  it('submits an internal note with the picked status and the suppression checkbox value', async () => {
    const onAddNewComment = vi.fn().mockResolvedValue(true);
    const { container } = renderConversation({ onAddNewComment });

    fireEvent.click(container.querySelector('#ticket-conversation-show-comment-editor-btn')!);
    fireEvent.click(container.querySelector<HTMLInputElement>('#ticket-conversation-internal-toggle')!);
    fireEvent.change(container.querySelector<HTMLSelectElement>('#ticket-conversation-status-after-posting-select')!, {
      target: { value: 'status-waiting' },
    });
    fireEvent.click(container.querySelector('#ticket-conversation-add-comment-btn')!);

    await waitFor(() => expect(onAddNewComment).toHaveBeenCalledTimes(1));
    expect(onAddNewComment.mock.calls[0][0]).toBe(true);
    expect(onAddNewComment.mock.calls[0][2]).toBe('status-waiting');
    expect(onAddNewComment.mock.calls[0][3]).toEqual({
      suppressContactNotifications: false,
      suppressInternalNotifications: false,
    });
  });

  it('re-enables the composer for a retry after a failed save', async () => {
    const onAddNewComment = vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    const { container } = renderConversation({ hideInternalTab: true, onAddNewComment });

    fireEvent.click(container.querySelector('#ticket-conversation-show-comment-editor-btn')!);
    const submit = () => container.querySelector<HTMLButtonElement>('#ticket-conversation-add-comment-btn');
    fireEvent.click(submit()!);

    await waitFor(() => expect(submit()).not.toBeDisabled());
    fireEvent.click(submit()!);

    await waitFor(() => expect(submit()).toBeNull());
    expect(onAddNewComment).toHaveBeenCalledTimes(2);
  });
  describe('resolution marking is MSP-only', () => {
    const open = (container: HTMLElement) =>
      fireEvent.click(container.querySelector('#ticket-conversation-show-comment-editor-btn')!);
    const submit = (container: HTMLElement) =>
      fireEvent.click(container.querySelector('#ticket-conversation-add-comment-btn')!);

    it('renders no resolution switch in the portal', () => {
      const { container } = renderConversation({ hideInternalTab: true });
      open(container);
      expect(container.querySelector('#ticket-conversation-resolution-toggle')).toBeNull();
    });

    it('still renders the resolution switch for MSP users', () => {
      const { container } = renderConversation();
      open(container);
      expect(container.querySelector('#ticket-conversation-resolution-toggle')).not.toBeNull();
    });

    it('opening the composer from the Resolution tab in the portal submits (false, false)', async () => {
      const onAddNewComment = vi.fn().mockResolvedValue(true);
      const { container } = renderConversation({ hideInternalTab: true, activeTab: 'resolution', onAddNewComment });
      open(container);
      submit(container);
      await waitFor(() => expect(onAddNewComment).toHaveBeenCalledTimes(1));
      expect(onAddNewComment).toHaveBeenCalledWith(false, false);
    });

    it('switching to the Resolution tab with the portal composer open submits (false, false)', async () => {
      const onAddNewComment = vi.fn().mockResolvedValue(true);
      const { container, rerender } = renderConversation({ hideInternalTab: true, onAddNewComment });
      open(container);
      rerender(
        <TicketConversation {...defaultProps} hideInternalTab activeTab="resolution" onAddNewComment={onAddNewComment} />
      );
      submit(container);
      await waitFor(() => expect(onAddNewComment).toHaveBeenCalledTimes(1));
      expect(onAddNewComment).toHaveBeenCalledWith(false, false);
    });

    it('MSP: opening the composer from the Resolution tab still marks it as a resolution', async () => {
      const onAddNewComment = vi.fn().mockResolvedValue(true);
      const { container } = renderConversation({ activeTab: 'resolution', onAddNewComment });
      open(container);
      expect(container.querySelector<HTMLInputElement>('#ticket-conversation-resolution-toggle')!.checked).toBe(true);
      submit(container);
      await waitFor(() => expect(onAddNewComment).toHaveBeenCalledTimes(1));
      expect(onAddNewComment.mock.calls[0][1]).toBe(true);
    });
  });
});
