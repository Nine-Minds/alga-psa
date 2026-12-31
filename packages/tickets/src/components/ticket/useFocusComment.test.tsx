/* @vitest-environment jsdom */

import React from 'react';
import { act, render, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { IComment } from '@alga-psa/types';
import TicketConversation from './TicketConversation';
import { BentoTimelineTile } from './bento/BentoTimelineTile';
import { TicketConversationViewContext } from './TicketConversationViewContext';
import type { FocusCommentRequest } from './useFocusComment';

// CommentItem is deliberately real: the scroll depends on the DOM id it renders.
vi.mock('next/dynamic', () => ({ default: () => () => null }));
vi.mock('@alga-psa/ui/editor', () => ({ RichTextViewer: () => null, TextEditor: () => null }));
vi.mock('@alga-psa/ui/lib/i18n/client', () => ({
  useFormatters: () => ({ locale: 'en', formatDate: String, formatNumber: String, formatRelativeTime: String }),
  useTranslation: () => ({ t: (key: string, fallback?: unknown) => (typeof fallback === 'string' ? fallback : key) }),
}));
vi.mock('@alga-psa/user-composition/actions', () => ({
  getContactAvatarUrlAction: vi.fn(), getUserContactId: vi.fn(), searchUsersForMentions: vi.fn(),
}));
vi.mock('@alga-psa/documents/actions/documentActions', () => ({ uploadDocument: vi.fn() }));
vi.mock('@alga-psa/core/context/DocumentsCrossFeatureContext', () => ({
  useDocumentsCrossFeature: () => ({ deleteDocument: vi.fn() }),
}));
vi.mock('../../actions/comment-actions/clipboardImageDraftActions', () => ({ deleteDraftClipboardImages: vi.fn() }));
vi.mock('../../actions/comment-actions/commentReactionActions', () => ({
  getCommentsReactionsBatch: vi.fn().mockResolvedValue({ reactions: {}, userNames: {} }), toggleCommentReaction: vi.fn(),
}));
vi.mock('../../actions/ticketActivityActions', () => ({ getTicketTimelineEntries: vi.fn().mockResolvedValue([]) }));
vi.mock('../../actions/ticketLayoutPreference', () => ({ setTicketLayoutPreference: vi.fn() }));

const COMMENT_ID = '7d0f5a52-3c11-4c39-9a35-0f5f0f0f0f01';
const conversations = [{
  tenant: 'tenant-1', comment_id: COMMENT_ID, thread_id: 'thread-1', user_id: 'user-1', author_type: 'internal',
  is_internal: false, is_resolution: false, created_at: '2026-12-10T12:00:00.000Z',
  note: JSON.stringify([{ type: 'paragraph', content: [{ type: 'text', text: 'Replaced the fuser', styles: {} }] }]),
}] as unknown as IComment[];

const shared = {
  conversations, userMap: {}, contactMap: {}, isEditing: false, currentComment: null, editorKey: 1,
  currentUser: { id: 'user-1', name: 'Agent Sender' }, onNewCommentContentChange: vi.fn(), onAddNewComment: vi.fn(),
  onContentChange: vi.fn(), statusAfterPostingOptions: [],
};
const onTabChange = vi.fn();

const entryView = (focusComment: FocusCommentRequest | null, activeTab = 'all-comments', comments = conversations) => (
  <TicketConversation
    {...shared} id="conversation" ticket={{ ticket_id: 'ticket-1', tenant: 'tenant-1' } as any} documents={[]}
    conversations={comments} activeTab={activeTab} onTabChange={onTabChange} onEdit={vi.fn()} onSave={vi.fn()} onClose={vi.fn()}
    onDelete={vi.fn()} focusComment={focusComment}
  />
);
const gridView = (focusComment: FocusCommentRequest | null, _activeTab?: string, comments = conversations) => (
  <BentoTimelineTile
    {...shared} conversations={comments} id="timeline" initialOrder="desc" ticketId="ticket-1" contactFirstName="Andrew"
    onSaveComment={vi.fn()} onCloseEdit={vi.fn()} onEditComment={vi.fn()} onDeleteComment={vi.fn()}
    focusComment={focusComment}
  />
);

describe('useFocusComment', () => {
  const scrolled = vi.fn();

  beforeEach(() => {
    vi.clearAllMocks();
    const store = new Map<string, string>();
    Object.defineProperty(window, 'localStorage', {
      configurable: true,
      value: { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => store.set(k, v), removeItem: (k: string) => store.delete(k) },
    });
    vi.stubGlobal('IntersectionObserver', class { observe() {} unobserve() {} disconnect() {} });
    Element.prototype.scrollIntoView = function scrollIntoView(this: Element) { scrolled(this); };
  });

  it.each([['entry view and drawer', entryView], ['grid view', gridView]])('scrolls to the comment: %s', async (_name, view) => {
    const { container, rerender } = render(view(null));
    expect(scrolled).not.toHaveBeenCalled();

    rerender(view({ commentId: COMMENT_ID }));
    await waitFor(() => expect(scrolled).toHaveBeenCalledTimes(1));
    expect(scrolled.mock.calls[0][0]).toBe(container.querySelector(`[id="${COMMENT_ID}"]`));
    expect(onTabChange).not.toHaveBeenCalled();

    rerender(view({ commentId: COMMENT_ID }));
    await waitFor(() => expect(scrolled).toHaveBeenCalledTimes(2));
  });

  it.each([['Entry', entryView], ['Grid', gridView]])('reveals and focuses an older linked reply in %s', async (_name, view) => {
    const replies = Array.from({ length: 5 }, (_, index) => ({
      ...conversations[0],
      comment_id: `reply-${index}`,
      parent_comment_id: COMMENT_ID,
      created_at: `2026-12-10T12:00:0${index + 1}.000Z`,
    }));
    const comments = [...conversations, ...replies];
    const content = view(null, 'all-comments', comments);
    const { container, rerender } = render(
      <TicketConversationViewContext.Provider value={{ hidden: false, managesAnchors: true, focus: null }}>
        {content}
      </TicketConversationViewContext.Provider>
    );
    expect(container.querySelector('[id="reply-0"]')).toBeNull();
    rerender(
      <TicketConversationViewContext.Provider value={{
        hidden: false, managesAnchors: true, focus: { commentId: 'reply-0' },
      }}>
        {content}
      </TicketConversationViewContext.Provider>
    );
    await waitFor(() => expect(scrolled).toHaveBeenCalledTimes(1));
    const reply = container.querySelector('[id="reply-0"]');
    expect(scrolled.mock.calls[0][0]).toBe(reply);
    expect(reply).toHaveAttribute('aria-current', 'true');
    expect(reply).toHaveFocus();
  });

  it.each([['Entry', entryView], ['Grid', gridView]])('focuses a linked reply arriving after the first attempt in %s', async (_name, view) => {
    const focus = { commentId: 'late-reply' };
    const replies = Array.from({ length: 5 }, (_, index) => ({
      ...conversations[0],
      comment_id: index === 0 ? focus.commentId : `late-reply-${index}`,
      parent_comment_id: COMMENT_ID,
      created_at: `2026-12-10T12:00:0${index + 1}.000Z`,
    }));
    const content = (comments: IComment[]) => (
      <TicketConversationViewContext.Provider value={{ hidden: false, managesAnchors: true, focus }}>
        {view(null, 'all-comments', comments)}
      </TicketConversationViewContext.Provider>
    );
    const { container, rerender } = render(content(conversations));
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 80)); });
    expect(scrolled).not.toHaveBeenCalled();

    rerender(content([...conversations, ...replies]));
    await waitFor(() => expect(scrolled).toHaveBeenCalledTimes(1));
    const reply = container.querySelector('[id="late-reply"]');
    expect(scrolled.mock.calls[0][0]).toBe(reply);
    expect(reply).toHaveFocus();
  });

  it('recomputes Entry comment visibility when only the link changes', async () => {
    const comments = [{ ...conversations[0], note: '' }];
    const content = (focus: FocusCommentRequest | null) => (
      <TicketConversationViewContext.Provider value={{ hidden: false, managesAnchors: true, focus }}>
        {entryView(null, 'all-comments', comments)}
      </TicketConversationViewContext.Provider>
    );
    const { container, rerender } = render(content(null));
    expect(container.querySelector(`[id="${COMMENT_ID}"]`)).toBeNull();
    rerender(content({ commentId: COMMENT_ID }));
    await waitFor(() => expect(container.querySelector(`[id="${COMMENT_ID}"]`)).toHaveFocus());
  });

  it('opens the All Comments tab first when the current tab hides the comment', async () => {
    const { rerender } = render(entryView(null, 'internal'));
    const request = { commentId: COMMENT_ID };
    rerender(entryView(request, 'internal'));
    await waitFor(() => expect(onTabChange).toHaveBeenCalledWith('all-comments'));
    rerender(entryView(request));
    await waitFor(() => expect(scrolled).toHaveBeenCalledTimes(1));
  });

  it('scrolls the copy in its own view when a page and a drawer show the same ticket', async () => {
    const { rerender } = render(<><div data-testid="page">{entryView(null)}</div><div data-testid="drawer">{entryView(null)}</div></>);
    rerender(<><div data-testid="page">{entryView(null)}</div><div data-testid="drawer">{entryView({ commentId: COMMENT_ID })}</div></>);
    await waitFor(() => expect(scrolled).toHaveBeenCalledTimes(1));
    expect(scrolled.mock.calls[0][0].closest('[data-testid]').dataset.testid).toBe('drawer');
  });
});
