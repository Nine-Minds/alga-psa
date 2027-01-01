// @vitest-environment jsdom

import React from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import TicketConversation from './TicketConversation';
import { TicketDataSourceProvider } from './TicketDataSourceContext';
import { nativeTicketDataSource } from '../../lib/nativeTicketDataSource';
import { composeTicketDataSource, type TicketConversationConfig } from '../../lib/ticketDataSource';
import { seatConversationConfig } from '../../lib/seatTicketConversation';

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

const capability = vi.hoisted(() => ({ enabled: false }));
vi.mock('@alga-psa/ui/hooks/useCapability', () => ({
  useCapability: () => ({ enabled: capability.enabled, admitted: capability.enabled, resolved: true }),
}));

vi.mock('@alga-psa/ui/components/CustomSelect', () => ({
  default: ({ id, value, onValueChange, options, placeholder }: any) => (
    <select id={id} value={value ?? ''} onChange={(event) => onValueChange(event.target.value)}>
      <option value="">{placeholder}</option>
      {options.map((option: any) => <option key={option.value} value={option.value}>{option.label}</option>)}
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
};

// The composer is driven by the data source's conversation config, never by the capability.
let conversationConfig: TicketConversationConfig = { audiences: ['requester', 'organization_private'] };

function renderConversation(overrides: Partial<TicketConversationProps> = {}) {
  return render(
    <TicketDataSourceProvider dataSource={composeTicketDataSource(nativeTicketDataSource, { conversation: conversationConfig })}>
      <TicketConversation
        {...defaultProps}
        {...overrides}
      />
    </TicketDataSourceProvider>
  );
}

describe('TicketConversation audience composer', () => {
  beforeEach(() => {
    localStorageMock.clear();
    Object.defineProperty(window, 'localStorage', { value: localStorageMock, configurable: true });
    Object.defineProperty(window, 'IntersectionObserver', {
      value: class {
        observe = vi.fn();
        unobserve = vi.fn();
        disconnect = vi.fn();
        takeRecords = vi.fn(() => []);
      },
      configurable: true,
    });
    capability.enabled = true;
    conversationConfig = { audiences: ['requester', 'organization_private'] };
    vi.clearAllMocks();
  });

  const open = (container: HTMLElement) => fireEvent.click(container.querySelector('#ticket-conversation-show-comment-editor-btn')!);
  const submit = (container: HTMLElement) => container.querySelector<HTMLButtonElement>('#ticket-conversation-add-comment-btn')!;
  const audienceSelect = (container: HTMLElement) => container.querySelector<HTMLSelectElement>('#ticket-conversation-audience-select')!;

  it('starts on the narrowest audience offered when the source names no default, and sends it', async () => {
    const onAddNewComment = vi.fn().mockResolvedValue(true);
    const { container } = renderConversation({ onAddNewComment });
    open(container);
    expect(container.querySelector('#ticket-conversation-internal-toggle')).toBeNull();
    expect(audienceSelect(container).value).toBe('organization_private');
    expect(screen.queryByRole('alert')).toBeNull();
    expect(submit(container)).not.toBeDisabled();
    fireEvent.click(submit(container));
    await waitFor(() => expect(onAddNewComment).toHaveBeenCalledTimes(1));
    expect(onAddNewComment.mock.calls[0][0]).toBe(true);
    expect(onAddNewComment.mock.calls[0][6]).toBe('organization_private');
  });

  it('offers only requester and organization private, and sends the chosen audience with matching visibility', async () => {
    const onAddNewComment = vi.fn().mockResolvedValue(true);
    const { container } = renderConversation({ onAddNewComment });
    open(container);
    expect(Array.from(audienceSelect(container).options).map((o) => o.value)).toEqual(['', 'requester', 'organization_private']);

    fireEvent.change(audienceSelect(container), { target: { value: 'organization_private' } });
    expect(submit(container)).not.toBeDisabled();
    fireEvent.click(submit(container));
    await waitFor(() => expect(onAddNewComment).toHaveBeenCalledTimes(1));
    const args = onAddNewComment.mock.calls[0];
    expect(args[0]).toBe(true);
    expect(args[6]).toBe('organization_private');
  });

  it('keeps the draft and audience when the publish is not confirmed', async () => {
    const onAddNewComment = vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    const { container } = renderConversation({ onAddNewComment });
    open(container);
    fireEvent.change(audienceSelect(container), { target: { value: 'requester' } });
    fireEvent.click(submit(container));
    await waitFor(() => expect(onAddNewComment).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(submit(container)).not.toBeDisabled());
    // Editor stays open and the audience choice survives for the retry.
    expect(audienceSelect(container).value).toBe('requester');
    fireEvent.click(submit(container));
    await waitFor(() => expect(onAddNewComment).toHaveBeenCalledTimes(2));
    expect(onAddNewComment.mock.calls[1][6]).toBe('requester');
  });

  it('offers Shared IT only when the config says so, and sends it', async () => {
    conversationConfig = { audiences: ['requester', 'shared_it', 'organization_private'] };
    const onAddNewComment = vi.fn().mockResolvedValue(true);
    const { container } = renderConversation({ onAddNewComment });
    open(container);
    expect(Array.from(audienceSelect(container).options).map((o) => o.value)).toEqual(['', 'requester', 'shared_it', 'organization_private']);
    fireEvent.change(audienceSelect(container), { target: { value: 'shared_it' } });
    fireEvent.click(submit(container));
    await waitFor(() => expect(onAddNewComment).toHaveBeenCalledTimes(1));
    expect(onAddNewComment.mock.calls[0][6]).toBe('shared_it');
  });

  it('an entitled sponsor on an ordinary (native config) ticket keeps the Internal toggle and no audience select', async () => {
    capability.enabled = true;
    conversationConfig = {};
    const onAddNewComment = vi.fn().mockResolvedValue(true);
    const { container } = renderConversation({ onAddNewComment });
    open(container);
    expect(container.querySelector('#ticket-conversation-internal-toggle')).not.toBeNull();
    expect(audienceSelect(container)).toBeNull();
    fireEvent.click(submit(container));
    await waitFor(() => expect(onAddNewComment).toHaveBeenCalledTimes(1));
    expect(onAddNewComment.mock.calls[0]).toHaveLength(6);
  });

  it('an open public draft falls back to Private when the ticket becomes co-managed', async () => {
    const onAddNewComment = vi.fn().mockResolvedValue(true);
    const withConfig = (config: TicketConversationConfig) => (
      <TicketDataSourceProvider dataSource={composeTicketDataSource(nativeTicketDataSource, { conversation: config })}>
        <TicketConversation {...defaultProps} onAddNewComment={onAddNewComment} />
      </TicketDataSourceProvider>
    );
    const { container, rerender } = render(withConfig({}));
    open(container);
    expect(container.querySelector<HTMLInputElement>('#ticket-conversation-internal-toggle')!.checked).toBe(false);

    rerender(withConfig(seatConversationConfig('msp', 'Private')));
    expect(audienceSelect(container).value).toBe('organization_private');
    fireEvent.click(submit(container));
    await waitFor(() => expect(onAddNewComment).toHaveBeenCalledTimes(1));
    expect(onAddNewComment.mock.calls[0][0]).toBe(true);
    expect(onAddNewComment.mock.calls[0][6]).toBe('organization_private');
  });

  describe('seat arrangement composers (F060, F061)', () => {
    const options = (container: HTMLElement) => Array.from(audienceSelect(container).options).map((o) => [o.value, o.textContent]);

    it('MSP staff on an arrangement client get Requester, Shared IT and Private in place of the Internal toggle, defaulting to Private', async () => {
      conversationConfig = seatConversationConfig('msp', 'Private');
      const onAddNewComment = vi.fn().mockResolvedValue(true);
      const { container } = renderConversation({ onAddNewComment });
      open(container);
      expect(container.querySelector('#ticket-conversation-internal-toggle')).toBeNull();
      expect(options(container)).toEqual([
        ['', 'Who can see this?'], ['requester', 'Requester'], ['shared_it', 'Shared IT'], ['organization_private', 'Private'],
      ]);
      expect(audienceSelect(container).value).toBe('organization_private');
      // Posting without touching the select writes Private (internal), through the existing audience argument.
      expect(submit(container)).not.toBeDisabled();
      fireEvent.click(submit(container));
      await waitFor(() => expect(onAddNewComment).toHaveBeenCalledTimes(1));
      expect(onAddNewComment.mock.calls[0][0]).toBe(true);
      expect(onAddNewComment.mock.calls[0][6]).toBe('organization_private');
    });

    it('a fresh composer returns to Private after another audience was posted', async () => {
      conversationConfig = seatConversationConfig('msp', 'Private');
      const { container } = renderConversation();
      open(container);
      fireEvent.change(audienceSelect(container), { target: { value: 'requester' } });
      fireEvent.click(submit(container));
      await waitFor(() => expect(container.querySelector('#ticket-conversation-show-comment-editor-btn')).not.toBeNull());
      open(container);
      expect(audienceSelect(container).value).toBe('organization_private');
    });

    it('a seat technician is offered Requester and Shared IT only, never Private, defaulting to Shared IT', async () => {
      conversationConfig = seatConversationConfig('client_it', 'Private');
      const onAddNewComment = vi.fn().mockResolvedValue(true);
      const { container } = renderConversation({ onAddNewComment });
      open(container);
      expect(container.querySelector('#ticket-conversation-internal-toggle')).toBeNull();
      expect(options(container)).toEqual([['', 'Who can see this?'], ['requester', 'Requester'], ['shared_it', 'Shared IT']]);
      expect(audienceSelect(container).value).toBe('shared_it');
      fireEvent.click(submit(container));
      await waitFor(() => expect(onAddNewComment).toHaveBeenCalledTimes(1));
      expect(onAddNewComment.mock.calls[0][6]).toBe('shared_it');
    });

    it('a ticket without a live arrangement (native config) keeps the legacy Internal toggle and no audience select', () => {
      conversationConfig = {};
      const { container } = renderConversation();
      open(container);
      expect(container.querySelector('#ticket-conversation-internal-toggle')).not.toBeNull();
      expect(audienceSelect(container)).toBeNull();
    });

    it('a source without a default starts on the narrowest audience it offers', () => {
      conversationConfig = { audiences: ['requester', 'organization_private'] };
      const { container } = renderConversation();
      open(container);
      expect(audienceSelect(container).value).toBe('organization_private');
      expect(submit(container)).not.toBeDisabled();
    });

    it('ignores a default the source does not offer, and starts on the narrowest it does', () => {
      conversationConfig = { audiences: ['requester', 'shared_it'], defaultAudience: 'organization_private' };
      const { container } = renderConversation();
      open(container);
      expect(audienceSelect(container).value).toBe('shared_it');
    });

    it('a resolution, which never offers Shared IT, falls back to the narrowest native audience', () => {
      conversationConfig = { audiences: ['requester', 'shared_it'], defaultAudience: 'shared_it' };
      const { container } = renderConversation({ activeTab: 'resolution' });
      open(container);
      expect(audienceSelect(container).value).toBe('requester');
      expect(submit(container)).not.toBeDisabled();
    });
  });
});
