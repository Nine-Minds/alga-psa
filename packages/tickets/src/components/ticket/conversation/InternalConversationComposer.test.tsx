/**
 * T013 (S16): the named-conversation composer. The draft actions are an in-memory store with the
 * server's revision rules, so remounting the screen stands in for a reload.
 */
import React, { useContext, useState } from 'react';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Conversation, ConversationDraft, ConversationDraftPayload } from '@alga-psa/conversations';
import type { ConversationShareDetails } from '@alga-psa/conversations/server';
import { FeatureFlagBootstrapProvider } from '@alga-psa/ui/capability/bootstrapContext';
import * as conversationActions from '../../../actions/ticketConversationActions';
import * as draftActions from '../../../actions/ticketConversationDraftActions';
import * as composerActions from '../../../actions/ticketConversationComposerActions';
import { TicketConversationViewContext } from '../TicketConversationViewContext';
import CommentItem from '../CommentItem';
import { TicketConversationNavigator } from '../TicketConversationNavigator';
import { nativeTicketDataSource } from '../../../lib/nativeTicketDataSource';
import { DRAFT_SAVE_DELAY_MS, draftSession } from './draftSession';
import { TicketMessageSharing } from './TicketMessageSharing';
import type { PreparedDraftPrefill } from './usePreparedDraftPrefill';

vi.mock('../../../actions/ticketConversationActions', () => ({
  getTicketConversationAttention: vi.fn(), acknowledgeTicketConversationMessages: vi.fn(),
  setTicketConversationFollowing: vi.fn(), setTicketConversationStatus: vi.fn(),
  createTicketConversation: vi.fn(), getTicketConversation: vi.fn(),
  canReadTicketConversationAnchor: vi.fn(), getTicketConversationActivity: vi.fn(),
  getTicketConversationCreationAudiences: vi.fn(), listTicketConversations: vi.fn(),
}));
const deleteComment = vi.hoisted(() => vi.fn());
vi.mock('../../../actions/comment-actions/commentActions', () => ({ deleteComment }));
vi.mock('../../../actions/ticketConversationDraftActions', () => ({
  getTicketConversationDraft: vi.fn(), saveTicketConversationDraft: vi.fn(),
  discardTicketConversationDraft: vi.fn(), publishTicketConversationDraft: vi.fn(),
  prepareTicketConversationShare: vi.fn(), listTicketConversationShareFiles: vi.fn(),
  listTicketConversationShareDetails: vi.fn(), consumePreparedTicketConversationDraft: vi.fn(),
}));
vi.mock('../../../actions/ticketConversationComposerActions', () => ({
  uploadTicketConversationFile: vi.fn(), describeTicketConversationFiles: vi.fn(),
  searchTicketConversationMentions: vi.fn(),
}));

vi.mock('@alga-psa/ui/components/CustomSelect', () => ({
  default: ({ id, label, options, onValueChange, value, disabled }: {
    id: string; label: string; value: string; disabled?: boolean;
    options: Array<{ label: string; value: string }>; onValueChange: (value: string) => void;
  }) => (
    <select id={id} aria-label={label} value={value} disabled={disabled}
      onChange={(event) => onValueChange(event.target.value)}>
      <option value="" />
      {options.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
    </select>
  ),
}));

// A plain textarea in place of BlockNote: one paragraph block per line.
vi.mock('@alga-psa/ui/editor', () => ({
  // The posted-message viewer, reduced to the same one line per block.
  RichTextViewer: ({ content }: { content: Array<{ content: Array<{ text: string }> }> }) => (
    <p>{content.map((block) => block.content.map((item) => item.text).join('')).join('\n')}</p>
  ),
  TextEditor: ({ id, initialContent, onContentChange, allowEveryoneMention, editable = true }: {
    id: string; initialContent?: string; allowEveryoneMention?: boolean; editable?: boolean;
    onContentChange: (blocks: unknown[]) => void;
  }) => {
    const text = initialContent
      ? (JSON.parse(initialContent) as Array<{ content: Array<{ text: string }> }>)
        .map((block) => block.content.map((item) => item.text).join('')).join('\n')
      : '';
    return (
      <textarea id={id} aria-label="Message" data-everyone={String(allowEveryoneMention ?? true)} defaultValue={text} readOnly={!editable}
        onChange={(event) => onContentChange(event.target.value.split('\n').map((line) => ({
          type: 'paragraph', content: line ? [{ type: 'text', text: line }] : [],
        })))} />
    );
  },
}));

const localesRoot = resolve(__dirname, '../../../../../../server/public/locales/en');
const en = JSON.parse(readFileSync(resolve(localesRoot, 'features/tickets.json'), 'utf8'));
const commonEn = JSON.parse(readFileSync(resolve(localesRoot, 'common.json'), 'utf8'));

vi.mock('@alga-psa/ui/lib/i18n/client', () => ({
  useTranslation: (namespace: string) => ({
    t: (key: string, options?: Record<string, unknown>) => {
      if (typeof options?.count === 'number') key += options.count === 1 ? '_one' : '_other';
      const [source, path] = key.startsWith('common:') ? [commonEn, key.slice('common:'.length)] : [namespace === 'common' ? commonEn : en, key];
      const translated = path.split('.').reduce((data: any, part: string) => data?.[part], source);
      return typeof translated === 'string'
        ? translated.replace(/{{(\w+)}}/g, (match, name: string) => String(options?.[name] ?? match))
        : typeof options?.defaultValue === 'string' ? options.defaultValue : key;
    },
  }),
  useFormatters: () => ({ formatDate: (date: string | Date) => String(date) }),
}));

const serving = { 'capability:ticket-conversations': true, 'capability:ticket-conversations:admit': false };
const admitted = { ...serving, 'capability:ticket-conversations:admit': true };
const closed = { 'capability:ticket-conversations': false, 'capability:ticket-conversations:admit': false };

/** The server's draft rules: compare-and-advance revisions, cleared rows kept, publish once per id. */
const store = new Map<string | null, ConversationDraft>();
const published = new Map<string, { commentId: string; content: string }>();
const conflict = { ok: false as const, code: 'CONVERSATION_DRAFT_CONFLICT' as const };
const current = (conversationId: string | null) => store.get(conversationId) ?? { revision: 0, payload: null };

const read = vi.mocked(conversationActions.getTicketConversation);
const list = vi.mocked(conversationActions.listTicketConversations);
const save = vi.mocked(draftActions.saveTicketConversationDraft);
const get = vi.mocked(draftActions.getTicketConversationDraft);
const publish = vi.mocked(draftActions.publishTicketConversationDraft);
const discard = vi.mocked(draftActions.discardTicketConversationDraft);
const prepareShare = vi.mocked(draftActions.prepareTicketConversationShare);
const shareFiles = vi.mocked(draftActions.listTicketConversationShareFiles);
const shareDetails = vi.mocked(draftActions.listTicketConversationShareDetails);
const consume = vi.mocked(draftActions.consumePreparedTicketConversationDraft);

let ids = 0;
let rows: Conversation[] = [];
function row(name: string): Conversation {
  // Fresh ids per test: draft sessions are module state.
  return {
    conversationId: `conversation-${++ids}`, name, audience: 'organization_private', ownerId: 'ticket-a',
    ownerType: 'ticket', tenant: 'tenant-a', kind: 'internal', kindRegistered: true, status: 'open', revision: 1,
    attentionVersion: 0, createdBy: 'technician-a', createdAt: '2026-12-24T12:00:00.000Z',
    updatedAt: '2026-12-24T12:00:00.000Z', canPost: true,
  };
}
let composerId: string | null = 'internal';
let messagesEditable = true;

beforeEach(() => {
  vi.resetAllMocks();
  // The selected conversation is part of the address.
  window.history.replaceState(null, '', '/msp/tickets/ticket-a');
  store.clear();
  published.clear();
  composerId = 'internal';
  messagesEditable = true;
  rows = [row('Escalation'), row('Triage')];
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({ width: 720 } as DOMRect);
  list.mockImplementation(async () => rows);
  vi.mocked(conversationActions.getTicketConversationCreationAudiences).mockResolvedValue([]);
  shareFiles.mockResolvedValue({ ok: true, result: [
    { fileId: 'chosen-file', fileName: 'chosen.txt', size: 10 },
    { fileId: 'other-file', fileName: 'other.txt', size: 20 },
  ] });
  shareDetails.mockResolvedValue({ ok: true, result: {} });
  consume.mockImplementation(async (_ticketId, { revision }) => {
    if (current(null).revision !== revision) return conflict;
    store.set(null, { revision: revision + 1, payload: null });
    return { ok: true, result: null };
  });
  prepareShare.mockImplementation(async (_ticketId, request) => {
    const draft = current(request.destinationConversationId);
    if (draft.revision !== request.expectedRevision ||
        (draft.payload && request.confirmedReplacementRevision !== draft.revision)) return conflict;
    store.set(request.destinationConversationId, {
      revision: draft.revision + 1, contentFormat: 'plain-text',
      payload: { ...payload('Prepared answer'), selectedFileIds: [...request.selectedFileIds ?? []] },
    });
    return { ok: true, result: draft.revision + 1 };
  });
  vi.mocked(conversationActions.getTicketConversationAttention).mockResolvedValue([]);
  vi.mocked(conversationActions.acknowledgeTicketConversationMessages).mockResolvedValue({ ok: true });
  read.mockImplementation(async (_ticketId, conversationId) => ({
    conversation: rows.find((candidate) => candidate.conversationId === conversationId)!,
    composer: composerId,
    messagesEditable,
    maxFileBytes: 1024,
    messages: [...published.values()].map((message) => ({
      comment_id: message.commentId, thread_id: 'thread', parent_comment_id: null, user_id: 'technician-a',
      note: message.content, markdown_content: null, created_at: '2026-12-24T12:00:00.000Z',
      authorName: 'Terry Tech', isOwn: true,
    })),
  }));
  get.mockImplementation(async (_ticketId, conversationId) => ({ ok: true, result: current(conversationId!) }));
  save.mockImplementation(async (_ticketId, conversationId, input) => {
    const draft = current(conversationId!);
    if (draft.revision !== input.expectedRevision) return conflict;
    store.set(conversationId!, { revision: draft.revision + 1, payload: input.payload });
    return { ok: true, result: draft.revision + 1 };
  });
  discard.mockImplementation(async (_ticketId, conversationId, revision) => {
    if (current(conversationId!).revision !== revision) return conflict;
    store.set(conversationId!, { revision: revision + 1, payload: null });
    return { ok: true, result: revision + 1 };
  });
  publish.mockImplementation(async (_ticketId, conversationId, input) => {
    const first = published.get(input.operationId);
    if (first) return { ok: true, result: { commentId: first.commentId, threadId: 'thread' } };
    const draft = current(conversationId);
    if (draft.revision !== input.revision || !draft.payload) return conflict;
    const commentId = `message-${published.size + 1}`;
    published.set(input.operationId, { commentId, content: draft.payload.content });
    store.set(conversationId, { revision: draft.revision + 1, payload: null });
    return { ok: true, result: { commentId, threadId: 'thread' } };
  });
});

afterEach(() => vi.useRealTimers());

const payload = (content: string): ConversationDraftPayload => ({
  content, parentCommentId: null, selectedFileIds: [], extensionFields: {},
});

const mainAuthor = {
  user_id: 'technician-a', first_name: 'Morgan', last_name: 'Main', user_type: 'internal', avatarUrl: null,
};

function MainShareTestControls({ ticketId, hasPublishedShareFiles }: { ticketId: string; hasPublishedShareFiles?: boolean }) {
  const { prefill } = useContext(TicketConversationViewContext);
  return (
    <>
      <CommentItem
        conversation={{
          comment_id: 'main-reply', note: 'Main reply', created_at: '2026-12-24T12:00:00.000Z',
          user_id: 'technician-a', author_type: 'internal', tenant: 'tenant-a', publish_state: 'published', parent_comment_id: 'main-root',
          ticket_id: ticketId, has_published_share_files: hasPublishedShareFiles,
        }}
        ticketId={ticketId} userMap={{ 'technician-a': mainAuthor }} contactMap={{}} isEditing={false} currentComment={null}
        onSave={() => {}} onClose={() => {}} onContentChange={() => {}}
      />
      {prefill && <button type="button" onClick={() => prefill.onPublished('native-publication')}>Confirm native publication</button>}
    </>
  );
}

function view(flags: Record<string, boolean> = serving, readOnly = false, {
  ticketId = 'ticket-a', extra = null, hasPublishedShareFiles,
}: { ticketId?: string; extra?: React.ReactNode; hasPublishedShareFiles?: boolean } = {}) {
  return (
    <FeatureFlagBootstrapProvider initialFeatureFlags={flags}>
      <TicketConversationNavigator id="navigator" ticketId={ticketId} readOnly={readOnly}>
        <MainShareTestControls ticketId={ticketId} hasPublishedShareFiles={hasPublishedShareFiles} />
        {extra}
        <textarea aria-label="Native ticket composer" defaultValue="Unsent ticket reply" />
      </TicketConversationNavigator>
    </FeatureFlagBootstrapProvider>
  );
}

function NativePublicationControls({ publishText }: { publishText: () => Promise<string> }) {
  const { prefill } = useContext(TicketConversationViewContext);
  const [inserted, setInserted] = useState<PreparedDraftPrefill>();
  return (
    <>
      <button type="button" disabled={!prefill} onClick={() => setInserted(prefill)}>Capture inserted revision</button>
      <button type="button" disabled={!inserted} onClick={async () => {
        if (inserted) inserted.onPublished(await publishText());
        setInserted(undefined);
      }}>Publish inserted text</button>
    </>
  );
}

const choose = async (name: RegExp | string) =>
  fireEvent.click(await screen.findByRole('button', { name: typeof name === 'string' ? new RegExp(`^${name}`) : name }));
const editor = () => screen.findByRole('textbox', { name: 'Message' });
const type = async (text: string) => fireEvent.change(await editor(), { target: { value: text } });
const postButton = () => screen.getByRole('button', { name: 'Post' });
const textOf = (conversationId: string) => store.get(conversationId)?.payload?.content ?? '';

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

describe('drafts survive', () => {
  it('flushes a pending save on switch and restores the text on return and after a reload', async () => {
    const page = render(view());
    await choose('Escalation');
    await type('Call the vendor');
    expect(save).not.toHaveBeenCalled();

    await choose('Triage');
    // Before the save delay has passed.
    await waitFor(() => expect(textOf(rows[0].conversationId)).toContain('Call the vendor'));
    expect(await editor()).toHaveValue('');
    await choose('Escalation');
    expect(await editor()).toHaveValue('Call the vendor');

    page.unmount();
    render(view());
    await choose('Escalation');
    expect(await editor()).toHaveValue('Call the vendor');
    expect(save).toHaveBeenCalledTimes(1);
  });

  it('autosaves after the delay, one save at a time, ending on the latest text', async () => {
    render(view());
    await choose('Escalation');
    const box = await editor();
    // `findBy` polls on timers, so hold the element before faking them.
    const typeNow = (text: string) => fireEvent.change(box, { target: { value: text } });
    vi.useFakeTimers();
    const slow = deferred<void>();
    let running = 0;
    let most = 0;
    const stored = save.getMockImplementation()!;
    save.mockImplementation(async (...args) => {
      most = Math.max(most, ++running);
      await slow.promise;
      const result = await stored(...args);
      running -= 1;
      return result;
    });
    typeNow('One');
    await act(async () => vi.advanceTimersByTimeAsync(DRAFT_SAVE_DELAY_MS));
    typeNow('One two');
    await act(async () => vi.advanceTimersByTimeAsync(DRAFT_SAVE_DELAY_MS));
    expect(save).toHaveBeenCalledTimes(1);
    await act(async () => { slow.resolve(); await vi.advanceTimersByTimeAsync(0); });
    expect(save.mock.calls.map((call) => call[2].expectedRevision)).toEqual([0, 1]);
    expect(most).toBe(1);
    expect(textOf(rows[0].conversationId)).toContain('One two');
  });

  it('warns on reload only while text is not yet saved', async () => {
    render(view());
    await choose('Escalation');
    await editor();
    const leaving = () => {
      const event = new Event('beforeunload', { cancelable: true });
      window.dispatchEvent(event);
      return event.defaultPrevented;
    };
    expect(leaving()).toBe(false);
    await type('Unsaved');
    expect(leaving()).toBe(true);
    await waitFor(() => expect(save).toHaveBeenCalled(), { timeout: 3000 });
    await waitFor(() => expect(leaving()).toBe(false));
  });

  it('keeps a session whose draft loaded before its composer was on screen', async () => {
    const { conversationId } = rows[0];
    const open = () => draftSession(nativeTicketDataSource.namedConversations!, 'ticket-a', conversationId);
    const session = open();
    await waitFor(() => expect(session.getState().phase).toBe('ready'));
    await act(async () => {});
    const unsubscribe = session.subscribe(() => {});
    session.setContent([{ type: 'paragraph', content: [{ type: 'text', text: 'Typed', styles: {} }] }] as never);
    const leaving = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(leaving);
    expect(leaving.defaultPrevented).toBe(true);
    expect(open()).toBe(session);
    await session.flush();
    unsubscribe();
    await act(async () => {});
    expect(open()).not.toBe(session);
  });

  it('refreshes the draft marker after a save and a discard', async () => {
    const attention = vi.mocked(conversationActions.getTicketConversationAttention);
    attention.mockImplementation(async () => rows.map(({ conversationId }) => ({
      conversationId, unreadCount: 0, hasDraft: store.get(conversationId)?.payload != null, status: 'open' as const,
      follow: 'on' as const, readPosition: 0,
    })));
    render(view());
    await choose('Escalation');
    await type('Marked');
    expect(await screen.findByRole('button', { name: /^Escalation.*Draft/ }, { timeout: 3000 })).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: 'Discard draft' }));
    fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Discard draft' }));
    await waitFor(() => expect(screen.queryByRole('button', { name: /^Escalation.*Draft/ })).toBeNull());
    expect(await editor()).toHaveValue('');
  });
});

describe('conflicts', () => {
  it('keeps the text and never overwrites the other session until the author chooses', async () => {
    render(view());
    await choose('Escalation');
    await editor();
    const conversationId = rows[0].conversationId;
    const other = { content: JSON.stringify([{ type: 'paragraph', content: [{ type: 'text', text: 'Other tab' }] }]),
      parentCommentId: null, selectedFileIds: [], extensionFields: {} };
    store.set(conversationId, { revision: 5, payload: other });
    await type('My words');
    expect(await screen.findByRole('alert', {}, { timeout: 3000 })).toHaveTextContent('somewhere else');
    expect(await editor()).toHaveValue('My words');
    expect(store.get(conversationId)).toEqual({ revision: 5, payload: other });
    expect(postButton()).toBeDisabled();

    fireEvent.click(screen.getByRole('button', { name: 'Keep my text' }));
    await waitFor(() => expect(textOf(conversationId)).toContain('My words'));
    expect(store.get(conversationId)?.revision).toBe(6);
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
  });

  it('can take the saved version instead', async () => {
    render(view());
    await choose('Escalation');
    await editor();
    store.set(rows[0].conversationId, { revision: 2, payload: {
      content: JSON.stringify([{ type: 'paragraph', content: [{ type: 'text', text: 'Other tab' }] }]),
      parentCommentId: null, selectedFileIds: [], extensionFields: {},
    } });
    await type('Mine');
    fireEvent.click(await screen.findByRole('button', { name: 'Use the saved version' }, { timeout: 3000 }));
    await waitFor(async () => expect(await editor()).toHaveValue('Other tab'));
  });
});

describe('posting', () => {
  it('saves the latest text, publishes that revision once for a double click, and shows it', async () => {
    render(view());
    await choose('Escalation');
    await type('Ship it');
    fireEvent.click(postButton());
    fireEvent.click(screen.getByRole('button', { name: /Post/ }));
    await waitFor(() => expect(published.size).toBe(1));
    expect(publish).toHaveBeenCalledTimes(1);
    expect(publish.mock.calls[0][2]).toEqual({ revision: 1, operationId: expect.stringMatching(/^[a-f0-9-]{36}$/) });
    expect(await screen.findByText('Ship it', { selector: 'p' })).toBeVisible();
    expect(await editor()).toHaveValue('');
    expect(screen.getByRole('textbox', { name: 'Native ticket composer', hidden: true })).toHaveValue('Unsent ticket reply');
  });

  it('reuses the operation id when the response was lost, so one message exists', async () => {
    const stored = publish.getMockImplementation()!;
    publish.mockImplementationOnce(async (...args) => {
      await stored(...args);
      throw new Error('connection lost');
    });
    render(view());
    await choose('Escalation');
    await type('Once');
    fireEvent.click(postButton());
    expect(await screen.findByRole('alert')).toHaveTextContent('try again');
    expect(await editor()).toHaveValue('Once');
    // Switching away and back keeps the operation id with the text.
    await choose('Triage');
    await choose('Escalation');
    expect(await editor()).toHaveValue('Once');
    fireEvent.click(postButton());
    await waitFor(async () => expect(await editor()).toHaveValue(''));
    expect(publish.mock.calls[1][2]).toEqual(publish.mock.calls[0][2]);
    expect(published.size).toBe(1);
  });

  it.each([
    ['keeps whole new lines only', 'Sent\nAfter', 'After', 'What you typed while it was sending'],
    ['keeps everything when the sent line changed', 'Sent and more', 'Sent and more', 'including what was posted'],
  ])('%s typed during the post', async (_label, typed, kept, notice) => {
    const gate = deferred<void>();
    const stored = publish.getMockImplementation()!;
    publish.mockImplementationOnce(async (...args) => { await gate.promise; return stored(...args); });
    render(view());
    await choose('Escalation');
    await type('Sent');
    fireEvent.click(postButton());
    await waitFor(() => expect(publish).toHaveBeenCalled());
    await type(typed);
    await act(async () => gate.resolve());
    expect(await screen.findByRole('status')).toHaveTextContent(notice);
    expect(await editor()).toHaveValue(kept);
    await waitFor(() => expect(textOf(rows[0].conversationId)).toContain(kept.split(' ')[0]), { timeout: 3000 });
    expect(screen.queryByText(/somewhere else/)).toBeNull();
  });

  it('publishes only what was saved, keeping what was typed during every save', async () => {
    render(view());
    await choose('Escalation');
    await editor();
    const box = () => screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'Message' });
    const typed = ['typed 0'];
    const stored = save.getMockImplementation()!;
    save.mockImplementation(async (...args) => {
      const result = await stored(...args);
      if (published.size === 0) {
        typed.push(`typed ${typed.length}`);
        fireEvent.change(box(), { target: { value: `${box().value}\n${typed.at(-1)}` } });
      }
      return result;
    });
    await type(typed[0]);
    fireEvent.click(postButton());
    await waitFor(() => expect(published.size).toBe(1));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Post' })).toBeEnabled());

    const [message] = [...published.values()];
    const sent = (JSON.parse(message.content) as Array<{ content: Array<{ text: string }> }>)
      .map((block) => block.content[0].text);
    expect(typed.length).toBeGreaterThan(1);
    expect([...sent, ...box().value.split('\n')]).toEqual(typed);
    await waitFor(() => expect(textOf(rows[0].conversationId)).toContain(typed.at(-1)!), { timeout: 3000 });
  });

  it('posts a draft that is only a file', async () => {
    vi.mocked(composerActions.uploadTicketConversationFile).mockResolvedValue(
      { ok: true, file: { fileId: 'file-a', fileName: 'log.txt', size: 4 } });
    render(view());
    await choose('Escalation');
    await editor();
    fireEvent.change(document.getElementById('navigator-composer-file-input')!,
      { target: { files: [new File(['logs'], 'log.txt')] } });
    await waitFor(() => expect(postButton()).toBeEnabled());
    fireEvent.click(postButton());
    await waitFor(() => expect(published.size).toBe(1));
    await waitFor(() => expect(screen.queryByText(/log\.txt/)).toBeNull());
    expect(await editor()).toHaveValue('');
  });

  it.each([
    ['CONVERSATION_PARENT_NOT_FOUND', 'Remove the reply'],
    ['CONVERSATION_MENTION_NOT_ALLOWED', 'cannot read this conversation'],
    ['FILE_NOT_FOUND', 'no longer available'],
  ] as const)('keeps the draft and explains %s', async (code, message) => {
    publish.mockResolvedValue({ ok: false, code });
    render(view());
    await choose('Escalation');
    await type('Keep me');
    fireEvent.click(postButton());
    expect(await screen.findByRole('alert')).toHaveTextContent(message);
    expect(await editor()).toHaveValue('Keep me');
    expect(textOf(rows[0].conversationId)).toContain('Keep me');
  });

  it('replies to a message and offers to remove a reply target that is gone', async () => {
    published.set('earlier', { commentId: 'message-earlier', content: 'Question' });
    render(view());
    await choose('Escalation');
    fireEvent.click(await screen.findByRole('button', { name: 'Reply' }));
    expect(screen.getByText('Replying to Terry Tech')).toBeVisible();
    await type('Answer');
    await waitFor(() => expect(store.get(rows[0].conversationId)?.payload?.parentCommentId).toBe('message-earlier'), { timeout: 3000 });
    published.clear();
    await choose('Triage');
    await choose('Escalation');
    expect(await screen.findByText(/no longer available/)).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: 'Remove reply' }));
    await waitFor(() => expect(store.get(rows[0].conversationId)?.payload?.parentCommentId).toBeNull());
  });
});

describe('discarding', () => {
  it('takes no changes while in flight, and is usable again when it fails', async () => {
    published.set('earlier', { commentId: 'message-earlier', content: 'Question' });
    const gate = deferred<void>();
    const stored = discard.getMockImplementation()!;
    discard.mockImplementationOnce(async () => { await gate.promise; return { ok: false, code: 'CONVERSATION_FORBIDDEN' }; });
    render(view());
    await choose('Escalation');
    await type('Old text');
    await waitFor(() => expect(save).toHaveBeenCalled(), { timeout: 3000 });
    const confirm = async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Discard draft' }));
      fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Discard draft' }));
    };

    await confirm();
    await waitFor(() => expect(discard).toHaveBeenCalled());
    expect(await editor()).toHaveAttribute('readonly');
    expect(screen.getByRole('button', { name: /^Attach/ })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Reply' }));
    expect(screen.queryByText('Replying to Terry Tech')).toBeNull();
    await act(async () => gate.resolve());
    expect(await screen.findByRole('alert')).toHaveTextContent('no longer have permission');
    expect(await editor()).not.toHaveAttribute('readonly');
    expect(await editor()).toHaveValue('Old text');

    discard.mockImplementation(stored);
    await confirm();
    await waitFor(async () => expect(await editor()).toHaveValue(''));
    expect(await editor()).not.toHaveAttribute('readonly');
  });
});

describe('files', () => {
  it('keeps saying which files were left out after the others are saved', async () => {
    const upload = vi.mocked(composerActions.uploadTicketConversationFile);
    upload.mockResolvedValueOnce({ ok: false, code: 'INVALID_FILE' })
      .mockRejectedValueOnce(new Error('connection lost'))
      .mockResolvedValue({ ok: true, file: { fileId: 'file-a', fileName: 'log.txt', size: 4 } });
    render(view());
    await choose('Escalation');
    await editor();
    const input = document.getElementById('navigator-composer-file-input')!;
    fireEvent.change(input, { target: { files: [
      new File(['x'.repeat(2048)], 'big.bin'), new File(['a'], 'bad.exe'), new File(['b'], 'lost.txt'),
      new File(['logs'], 'log.txt'),
    ] } });
    await waitFor(() => expect(store.get(rows[0].conversationId)?.payload?.selectedFileIds).toEqual(['file-a']));
    await type('Still here after another save');
    await waitFor(() => expect(textOf(rows[0].conversationId)).toContain('Still here'), { timeout: 3000 });
    const alert = screen.getByRole('alert');
    expect(alert).toHaveTextContent('big.bin: That file is too large');
    expect(alert).toHaveTextContent('bad.exe: That file could not be attached');
    expect(alert).toHaveTextContent('lost.txt: The file upload failed');

    // The next attempt starts clean.
    fireEvent.change(input, { target: { files: [new File(['logs'], 'again.txt')] } });
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
  });

  it('uploads, restores names with a draft, marks a missing file and refuses an oversized one', async () => {
    vi.mocked(composerActions.uploadTicketConversationFile).mockResolvedValue(
      { ok: true, file: { fileId: 'file-a', fileName: 'log.txt', size: 4 } });
    vi.mocked(composerActions.describeTicketConversationFiles).mockResolvedValue([]);
    const page = render(view());
    await choose('Escalation');
    await editor();
    const input = document.getElementById('navigator-composer-file-input')!;
    fireEvent.change(input, { target: { files: [new File(['x'.repeat(2048)], 'big.bin')] } });
    expect(await screen.findByRole('alert')).toHaveTextContent('too large');
    expect(composerActions.uploadTicketConversationFile).not.toHaveBeenCalled();
    fireEvent.change(input, { target: { files: [new File(['logs'], 'log.txt')] } });
    expect(await screen.findByText(/log\.txt \(4 Bytes\)/)).toBeVisible();
    await waitFor(() => expect(store.get(rows[0].conversationId)?.payload?.selectedFileIds).toEqual(['file-a']));
    expect(textOf(rows[0].conversationId)).not.toContain('log.txt');
    expect(postButton()).toBeEnabled();

    page.unmount();
    render(view());
    await choose('Escalation');
    expect(await screen.findByText(/This file is no longer available/)).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: /Remove file/ }));
    await waitFor(() => expect(store.get(rows[0].conversationId)?.payload).toBeNull());
  });
});

describe('who gets a composer', () => {
  it.each([
    ['the viewer cannot post', () => { rows = rows.map((r) => ({ ...r, canPost: false })); }, false],
    ['the screen is read-only', () => {}, true],
    ['the kind has no known composer', () => { composerId = 'email'; }, false],
    ['the kind is unregistered', () => { composerId = null; }, false],
  ])('shows none when %s', async (_label, arrange, readOnly) => {
    published.set('earlier', { commentId: 'message-earlier', content: 'Hello' });
    arrange();
    render(view(serving, readOnly));
    await choose('Escalation');
    expect(await screen.findByText('Hello')).toBeVisible();
    expect(screen.queryByRole('textbox', { name: 'Message' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Post' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Reply' })).toBeNull();
    expect(get).not.toHaveBeenCalled();
  });

  it('offers no edit, delete or reactions when the server says messages cannot change', async () => {
    published.set('earlier', { commentId: 'message-earlier', content: 'Sent' });
    messagesEditable = false;
    render(view());
    await choose('Escalation');
    expect(await screen.findByText('Sent')).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Edit' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Delete' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'React' })).toBeNull();
  });

  it('offers edit and delete on the viewer\'s own messages only, without @everyone', async () => {
    published.set('earlier', { commentId: 'message-earlier', content: 'Mine' });
    render(view());
    await choose('Escalation');
    expect(await screen.findByRole('button', { name: 'Edit' })).toBeVisible();
    expect(screen.getByRole('button', { name: 'Delete' })).toBeVisible();
    expect(screen.getByRole('button', { name: 'React' })).toBeVisible();
    expect(await editor()).toHaveAttribute('data-everyone', 'false');
  });
});

describe('a linked message', () => {
  it('opens focused with the composer, and posting neither re-focuses it nor remounts the composer', async () => {
    published.set('earlier', { commentId: 'message-earlier', content: 'Linked' });
    window.history.replaceState(null, '', `/msp/tickets/ticket-a?conversation=${rows[0].conversationId}#comment-message-earlier`);
    render(view());
    const linked = (await screen.findByText('Linked')).closest('li')!;
    expect(linked).toHaveFocus();
    expect(linked).toHaveAttribute('id', 'comment-message-earlier');

    const box = await editor();
    await type('My answer');
    box.focus();
    fireEvent.click(postButton());
    expect(await screen.findByText('My answer', { selector: 'p' })).toBeVisible();
    expect(screen.getByText('Linked').closest('li')).toBe(linked);
    expect(linked).not.toHaveFocus();
  });

  it('stays open when the viewer deletes the message it was opened at', async () => {
    published.set('earlier', { commentId: 'message-earlier', content: 'Linked' });
    published.set('other', { commentId: 'message-other', content: 'Still here' });
    window.history.replaceState(null, '', `/msp/tickets/ticket-a?conversation=${rows[0].conversationId}#comment-message-earlier`);
    render(view());
    await screen.findByText('Linked');
    deleteComment.mockImplementation(async () => { published.delete('earlier'); });
    fireEvent.click(screen.getAllByRole('button', { name: 'Delete' })[0]);
    fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Delete' }));
    await waitFor(() => expect(screen.queryByText('Linked')).toBeNull());
    expect(screen.getByText('Still here')).toBeVisible();
    expect(await editor()).toBeVisible();
  });
});

describe('native composers', () => {
  it('are the same mounted element before and after using a named composer', async () => {
    render(view());
    const native = screen.getByRole('textbox', { name: 'Native ticket composer' });
    fireEvent.change(native, { target: { value: 'Half a reply' } });
    await choose('Escalation');
    await type('Internal note');
    expect(native).not.toBeVisible();
    await choose(/^Ticket$/);
    expect(screen.getByRole('textbox', { name: 'Native ticket composer' })).toBe(native);
    expect(native).toHaveValue('Half a reply');
    await waitFor(() => expect(textOf(rows[0].conversationId)).toContain('Internal note'));
  });

  it.each(['../TicketDetails.tsx', '../bento/TicketBentoLayout.tsx'])('%s only wraps its composer in the navigator', (file) => {
    const source = readFileSync(resolve(__dirname, file), 'utf8');
    expect(source.match(/<TicketConversationNavigator /g)).toHaveLength(1);
    expect(source).not.toMatch(/conversation\/|InternalConversationComposer/);
  });

  it('T029 keeps the ordinary composer available without a paid mode in the admitted Community composition', async () => {
    vi.mocked(conversationActions.getTicketConversationCreationAudiences).mockResolvedValue(['organization_private']);
    render(view({ ...serving, 'capability:ticket-conversations:admit': true }));
    await choose('Escalation');
    await type('Community note');
    expect(postButton()).toBeEnabled();
    expect(screen.queryByRole('button', { name: 'Ask AI' })).not.toBeInTheDocument();
    expect(document.querySelector('[id$="-ask-ai-form"]')).toBeNull();
  });

  it('shows persisted AI authorship in named messages and All activity even with admission off', async () => {
    const conversation = rows[0];
    read.mockResolvedValue({
      conversation, composer: 'internal', messagesEditable: true,
      messages: [{
        comment_id: 'answer', thread_id: 'exchange', parent_comment_id: null, user_id: null, author_type: 'ai',
        note: 'Persisted model answer', markdown_content: null, created_at: '2026-12-24T12:00:00.000Z',
      }],
    });
    vi.mocked(conversationActions.getTicketConversationActivity).mockResolvedValue([{
      commentId: 'answer', conversationId: conversation.conversationId, conversationName: conversation.name,
      authorType: 'ai', note: 'Persisted model answer', markdownContent: null, createdAt: '2026-12-24T12:00:00.000Z',
    }]);
    render(view());
    await choose('Escalation');
    expect(await screen.findByText('AI', { exact: true })).toBeVisible();
    expect(screen.queryByText('Unknown user')).not.toBeInTheDocument();
    await choose('All activity');
    expect(await screen.findByText('AI', { exact: true })).toBeVisible();
  });

  it('names the AI as the author a reply answers', async () => {
    const message = { thread_id: 'exchange', markdown_content: null, created_at: '2026-12-24T12:00:00.000Z' };
    read.mockResolvedValue({
      conversation: rows[0], composer: 'internal', messagesEditable: true,
      messages: [
        { ...message, comment_id: 'answer', parent_comment_id: null, user_id: null, author_type: 'ai', note: 'Persisted model answer' },
        { ...message, comment_id: 'follow-up', parent_comment_id: 'answer', user_id: 'technician-a', author_type: 'internal',
          note: 'Thanks', authorName: 'Terry Tech' },
      ],
    });
    render(view());
    await choose('Escalation');
    expect(await screen.findByRole('button', { name: /^Replying to AI/ })).toBeVisible();
  });

  it('makes no named-conversation request with the flag off', () => {
    render(view(closed));
    expect(screen.getByRole('textbox')).toHaveValue('Unsent ticket reply');
    for (const action of [...Object.values(conversationActions), ...Object.values(draftActions), ...Object.values(composerActions)]) {
      expect(action).not.toHaveBeenCalled();
    }
  });
});


describe('T013 sharing and prepared draft lifecycle', () => {
  const sharedFile = { fileId: 'published-copy', fileName: 'published.txt', size: 9 };
  const fileDetails = { files: [sharedFile], origin: null };
  const selectDestination = (conversationId: string) => fireEvent.change(screen.getByRole('combobox', { name: 'Destination' }),
    { target: { value: conversationId } });
  const press = async (name: string) => fireEvent.click(await screen.findByRole('button', { name }));
  const share = async (destination: string) => {
    await press('Share');
    await screen.findByRole('checkbox', { name: 'chosen.txt' });
    selectDestination(destination);
  };

  it('keeps S20 controls and requests off for served tenants when admission is disabled', async () => {
    store.set(null, { revision: 1, payload: payload('Earlier share') });
    published.set('previous', { commentId: 'named-reply', content: 'Named reply' });
    render(view(serving, false, { hasPublishedShareFiles: true }));
    expect(screen.queryByRole('link', { name: sharedFile.fileName })).not.toBeInTheDocument();
    await choose('Escalation');
    expect(await screen.findByText('Named reply')).toBeVisible();
    expect(await editor()).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Share' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Confirm native publication' })).not.toBeInTheDocument();
    expect(get.mock.calls.every(([, destination]) => destination !== null)).toBe(true);
    for (const action of [prepareShare, shareFiles, shareDetails, consume]) expect(action).not.toHaveBeenCalled();
  });

  it.each(['staff', 'seat'])('shows the same published copy with authorized origin for %s', async (viewer) => {
    const origin = {
      sourceCommentId: 'private-reply', sourceConversationId: rows[0].conversationId,
      sourceRevision: '1', sourceContentHash: 'hash',
    };
    if (viewer === 'seat') rows = [];
    shareDetails.mockResolvedValue({
      ok: true, result: { 'main-reply': { ...fileDetails, origin: viewer === 'staff' ? origin : null } },
    });
    render(view(admitted, false, { hasPublishedShareFiles: true }));
    expect(await screen.findByRole('link', { name: sharedFile.fileName }))
      .toHaveAttribute('href', '/api/conversation-files/published-copy');
    expect(shareDetails).toHaveBeenCalledExactlyOnceWith('ticket-a', ['main-reply']);
    if (viewer === 'staff') {
      expect(screen.getByRole('button', { name: 'Shared from a conversation' })).toBeVisible();
      expect(screen.getByRole('button', { name: 'Share' })).toBeVisible();
    } else {
      expect(screen.queryByRole('button', { name: /^Shared from/ })).not.toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'Share' })).not.toBeInTheDocument();
      expect(screen.queryByText('Escalation')).not.toBeInTheDocument();
      expect(get).not.toHaveBeenCalled();
    }
  });

  it('drops in-flight copy details when switching to an ordinary ticket and reloads them on return', async () => {
    rows = [];
    const late = deferred<Awaited<ReturnType<typeof draftActions.listTicketConversationShareDetails>>>();
    shareDetails.mockReturnValueOnce(late.promise).mockResolvedValue({
      ok: true, result: { 'main-reply': fileDetails },
    });
    const sharedTicket = view(admitted, false, { hasPublishedShareFiles: true });
    const ordinaryTicket = view(admitted, false, { ticketId: 'ordinary' });
    const page = render(sharedTicket);
    await waitFor(() => expect(shareDetails).toHaveBeenCalledTimes(1));
    await act(async () => page.rerender(ordinaryTicket));
    await act(async () => late.resolve({ ok: true, result: { 'main-reply': fileDetails } }));
    expect(shareDetails).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('link', { name: sharedFile.fileName })).not.toBeInTheDocument();

    page.rerender(sharedTicket);
    expect(await screen.findByRole('link', { name: sharedFile.fileName })).toBeVisible();
    await act(async () => page.rerender(ordinaryTicket));
    expect(screen.queryByRole('link', { name: sharedFile.fileName })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Share' })).not.toBeInTheDocument();
    expect(shareDetails.mock.calls).toEqual([['ticket-a', ['main-reply']], ['ticket-a', ['main-reply']]]);
    expect(get).not.toHaveBeenCalled();
  });

  it('does not offer share or insertion on a read-only screen even with admission on', async () => {
    store.set(null, { revision: 1, payload: payload('Earlier share') });
    published.set('previous', { commentId: 'named-reply', content: 'Named reply' });
    render(view(admitted, true));
    await choose('Escalation');
    expect(await screen.findByText('Named reply')).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Share' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Confirm native publication' })).not.toBeInTheDocument();
    expect(prepareShare).not.toHaveBeenCalled();
    expect(get).not.toHaveBeenCalled();
  });

  it.each([closed, { ...closed, 'capability:ticket-conversations:admit': true }])(
    'adds no S20 reads on an ordinary ticket with no continued service (%j)', async (flags) => {
      rows = [];
      await act(async () => { render(view(flags)); });
      expect(list).toHaveBeenCalledTimes(flags['capability:ticket-conversations:admit'] ? 1 : 0);
      expect(screen.queryByRole('button', { name: 'Share' })).not.toBeInTheDocument();
      expect(get).not.toHaveBeenCalled();
      expect(shareDetails).not.toHaveBeenCalled();
    },
  );

  it('starts reads only after this served tenant’s ticket gains a readable conversation', async () => {
    const elsewhere = { ...row('Elsewhere'), ownerId: 'ticket-elsewhere' };
    const first = row('First conversation');
    const nextList = deferred<Conversation[]>();
    const allRows = [elsewhere];
    list.mockImplementation(async (ticketId) => ticketId === 'ticket-b'
      ? nextList.promise : allRows.filter((conversation) => conversation.ownerId === ticketId));
    rows = allRows;
    vi.mocked(conversationActions.getTicketConversationCreationAudiences).mockResolvedValue(['organization_private']);
    vi.mocked(conversationActions.createTicketConversation).mockImplementation(async () => {
      allRows.push(first);
      return { ok: true, conversation: first };
    });
    const pageFor = (ticketId: string, count: number) => view(admitted, false, {
      ticketId,
      extra: Array.from({ length: count }, (_, index) => (
        <TicketMessageSharing key={index} id={`batch-${index}`} commentId={`comment-${index}`} />
      )),
    });
    const expectNoReads = () => {
      expect(get).not.toHaveBeenCalled();
      expect(shareDetails).not.toHaveBeenCalled();
      expect(screen.queryByRole('button', { name: 'Share' })).not.toBeInTheDocument();
    };
    const page = render(pageFor('ticket-a', 2));
    await screen.findByRole('button', { name: 'New conversation' });
    expectNoReads();
    await act(async () => page.rerender(pageFor('ticket-a', 5)));
    expectNoReads();

    await press('New conversation');
    fireEvent.change(screen.getByRole('textbox', { name: 'Name' }), { target: { value: first.name } });
    await press('Create');
    await screen.findByRole('heading', { name: first.name });
    await choose('Ticket');
    await waitFor(() => expect(screen.getAllByRole('button', { name: 'Share' })).toHaveLength(6));
    expect(get).toHaveBeenCalledWith('ticket-a', null);
    expect(shareDetails).toHaveBeenCalledExactlyOnceWith('ticket-a',
      ['main-reply', 'comment-0', 'comment-1', 'comment-2', 'comment-3', 'comment-4']);

    get.mockClear();
    shareDetails.mockClear();
    await act(async () => page.rerender(pageFor('ticket-b', 6)));
    expectNoReads();
    await act(async () => nextList.resolve([]));
    await act(async () => page.rerender(pageFor('ticket-b', 8)));
    expectNoReads();
    expect(list.mock.calls.map(([ticketId]) => ticketId)).toEqual(['ticket-a', 'ticket-a', 'ticket-b']);
  });

  it('shares a main reply to an authorized destination with only explicitly chosen files', async () => {
    rows.push({ ...row('Read-only conversation'), canPost: false });
    const page = render(view(admitted));
    await share(rows[0].conversationId);
    const dialog = screen.getByRole('dialog');
    expect(within(dialog).getByRole('option', { name: 'Escalation' })).toBeInTheDocument();
    expect(within(dialog).queryByRole('option', { name: 'Read-only conversation' })).not.toBeInTheDocument();
    expect(within(dialog).queryByRole('option', { name: 'Ticket' })).not.toBeInTheDocument();
    const chosen = within(dialog).getByRole('checkbox', { name: 'chosen.txt' });
    expect(chosen).not.toBeChecked();
    expect(within(dialog).getByRole('checkbox', { name: 'other.txt' })).not.toBeChecked();
    fireEvent.click(chosen);
    await press('Prepare draft');
    await waitFor(() => expect(prepareShare).toHaveBeenCalledWith('ticket-a', {
      sourceCommentId: 'main-reply', destinationConversationId: rows[0].conversationId,
      expectedRevision: 0, selectedFileIds: ['chosen-file'],
    }));
    expect(await editor()).toHaveValue('Prepared answer');
    expect(publish).not.toHaveBeenCalled();
    await type('Edited prepared answer');
    await choose('Triage');
    await choose('Escalation');
    expect(await editor()).toHaveValue('Edited prepared answer');
    page.unmount();
    render(view(admitted));
    expect(await editor()).toHaveValue('Edited prepared answer');
  });

  it('announces a preparation failure and retries with the selected destination and files', async () => {
    prepareShare.mockRejectedValueOnce(new Error('Request interrupted'));
    render(view(admitted));
    await share(rows[0].conversationId);
    const dialog = screen.getByRole('dialog');
    const file = within(dialog).getByRole('checkbox', { name: 'chosen.txt' });
    fireEvent.click(file);
    await press('Prepare draft');
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('Could not prepare the draft');
    expect(file).toBeChecked();
    await press('Prepare draft');
    expect(await editor()).toHaveValue('Prepared answer');
    const request = { sourceCommentId: 'main-reply', destinationConversationId: rows[0].conversationId,
      expectedRevision: 0, selectedFileIds: ['chosen-file'] };
    expect(prepareShare.mock.calls).toEqual([['ticket-a', request], ['ticket-a', request]]);
  });

  it('requires fresh confirmation after a concurrent change and protects the draft on cancel', async () => {
    const destination = rows[0].conversationId;
    store.set(destination, { revision: 3, payload: payload('Original draft') });
    render(view(admitted));
    await share(destination);
    await press('Prepare draft');
    await press('Cancel');
    expect(prepareShare).not.toHaveBeenCalled();
    expect(textOf(destination)).toBe('Original draft');

    await share(destination);
    await press('Prepare draft');
    await screen.findByRole('button', { name: 'Replace saved draft' });
    store.set(destination, { revision: 4, payload: payload('Newer work') });
    await press('Replace saved draft');
    expect(await screen.findByRole('alert')).toHaveTextContent('changed');
    expect(textOf(destination)).toBe('Newer work');
    expect(prepareShare).toHaveBeenCalledTimes(1);
    expect(prepareShare.mock.calls[0][1]).toMatchObject({ expectedRevision: 3, confirmedReplacementRevision: 3 });
    await press('Replace saved draft');
    expect(await editor()).toHaveValue('Prepared answer');
    expect(prepareShare.mock.calls[1][1]).toMatchObject({ expectedRevision: 4, confirmedReplacementRevision: 4 });
  });

  it('shares a named reply to Ticket, projects only a returned origin, and retries only consumption', async () => {
    published.set('earlier', { commentId: 'named-reply', content: 'Named answer' });
    const authorized: Record<string, ConversationShareDetails> = {
      'named-reply': {
        origin: { sourceCommentId: 'main-reply', sourceConversationId: null, sourceRevision: '1', sourceContentHash: 'hash' },
        files: [],
      },
    };
    shareDetails.mockImplementation(async (_ticketId, commentIds) => ({
      ok: true, result: commentIds.includes('named-reply') ? authorized : {},
    }));
    consume.mockRejectedValueOnce(new Error('lost response'));
    const page = render(view(admitted));
    expect(screen.queryByRole('button', { name: /^Shared from/ })).not.toBeInTheDocument();
    await choose('Escalation');
    expect(await screen.findByRole('button', { name: 'Shared from the ticket stream' })).toBeVisible();
    await share('ticket');
    expect(within(screen.getByRole('dialog')).queryByRole('option', { name: 'Escalation' })).not.toBeInTheDocument();
    await press('Prepare draft');
    await waitFor(() => expect(prepareShare.mock.calls[0]?.[1]).toMatchObject({ sourceCommentId: 'named-reply', destinationConversationId: null }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(consume).not.toHaveBeenCalled();
    page.unmount();
    const publishText = vi.fn(async () => 'native-publication');
    render(view(admitted, false, { extra: <NativePublicationControls publishText={publishText} /> }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Capture inserted revision' })).toBeEnabled());
    await press('Capture inserted revision');
    await press('Publish inserted text');
    expect(await screen.findByRole('alert')).toHaveTextContent('Clearing the prepared draft could not be confirmed');
    expect(screen.queryByRole('button', { name: 'Retry publishing files' })).not.toBeInTheDocument();
    const readCount = shareDetails.mock.calls.length;
    await press('Retry clearing draft');
    await waitFor(() => expect(consume.mock.calls).toEqual([
      ['ticket-a', { revision: 1, commentId: 'native-publication' }],
      ['ticket-a', { revision: 1, commentId: 'native-publication' }],
    ]));
    await waitFor(() => expect(current(null).payload).toBeNull());
    await waitFor(() => expect(shareDetails.mock.calls.length).toBeGreaterThan(readCount));
    expect(publishText).toHaveBeenCalledTimes(1);
    expect(prepareShare).toHaveBeenCalledTimes(1);
  });

  it.each(['conflict', 'rejected result', 'interrupted request', 'conflict on retry'] as const)(
    'reports file-bearing consumption after a native post (%s)', async (outcome) => {
      const original = { revision: 4, payload: { ...payload('Older text'), selectedFileIds: ['chosen-file'] } };
      const replacement = { revision: 5, payload: payload('Other tab’s text') };
      store.set(null, original);
      const native = deferred<string>();
      const publishText = vi.fn(() => native.promise);
      const filePublication = vi.fn();
      consume.mockImplementation(async (_ticketId, { revision }) => {
        if (current(null).revision !== revision) return conflict;
        filePublication(current(null).payload?.selectedFileIds);
        store.set(null, { revision: revision + 1, payload: null });
        return { ok: true, result: null };
      });
      if (outcome === 'rejected result' || outcome === 'conflict on retry') {
        consume.mockResolvedValueOnce({ ok: false, code: 'CONVERSATION_DRAFT_COMMENT_NOT_FOUND' });
      } else if (outcome === 'interrupted request') {
        consume.mockRejectedValueOnce(new Error('interrupted response'));
      }
      render(view(admitted, false, { extra: <NativePublicationControls publishText={publishText} /> }));
      const capture = await screen.findByRole('button', { name: 'Capture inserted revision' });
      await waitFor(() => expect(capture).toBeEnabled());
      fireEvent.click(capture);
      await press('Publish inserted text');
      expect(consume).not.toHaveBeenCalled();
      if (outcome === 'conflict' || outcome === 'conflict on retry') {
        store.set(null, replacement);
        // Refresh the current saved draft while the native request still holds the inserted revision.
        await choose('Escalation');
        await editor();
        await choose('Ticket');
        await waitFor(() => expect(capture).toBeEnabled());
      }
      const readCount = shareDetails.mock.calls.length;
      const originalRequest = ['ticket-a', { revision: 4, commentId: 'native-publication' }];
      await act(async () => native.resolve('native-publication'));
      if (outcome !== 'conflict') {
        expect(await screen.findByRole('alert')).toHaveTextContent(
          'The text was posted. Publication of the selected files could not be confirmed.',
        );
        expect(screen.queryByRole('button', { name: 'Retry clearing draft' })).not.toBeInTheDocument();
        await press('Retry publishing files');
      }
      const expectConflict = outcome === 'conflict' || outcome === 'conflict on retry';
      if (expectConflict) {
        expect(await screen.findByRole('alert')).toHaveTextContent(
          'The text was posted. The selected files were not published, and the changed draft was kept.',
        );
        await waitFor(() => expect(capture).toBeEnabled());
        expect(current(null)).toEqual(replacement);
        expect(filePublication).not.toHaveBeenCalled();
      } else {
        await waitFor(() => expect(screen.queryByRole('alert')).not.toBeInTheDocument());
        await waitFor(() => expect(shareDetails.mock.calls.length).toBeGreaterThan(readCount));
        expect(current(null).payload).toBeNull();
        expect(filePublication).toHaveBeenCalledExactlyOnceWith(['chosen-file']);
      }
      expect(consume.mock.calls).toEqual(outcome === 'conflict' ? [originalRequest] : [originalRequest, originalRequest]);
      expect(publishText).toHaveBeenCalledTimes(1);
      expect(screen.queryByRole('button', { name: 'Retry publishing files' })).not.toBeInTheDocument();
    },
  );
});

describe('reply context', () => {
  type Message = conversationActions.TicketConversationViewMessage;
  const message = (commentId: string, overrides: Partial<Message> = {}): Message => ({
    comment_id: commentId, thread_id: 'thread', parent_comment_id: null, user_id: 'technician-a',
    note: `Body of ${commentId}`, markdown_content: null, created_at: '2026-12-24T12:00:00.000Z',
    authorName: 'Terry Tech', isOwn: true, ...overrides,
  });
  const serve = (messages: Message[]) => read.mockImplementation(async () => ({
    conversation: rows[0], composer: 'internal', messagesEditable: true, maxFileBytes: 1024, messages,
  }));
  const item = (commentId: string) => document.getElementById(`comment-${commentId}`)!;
  const jumpLink = (commentId: string) => within(item(commentId)).queryByRole('button', { name: /^Replying to/ });
  const open = async () => {
    render(view());
    await choose('Escalation');
    await screen.findByRole('region', { name: 'Escalation' });
  };

  it('names the parent author and a truncated plain-text excerpt, only on replies', async () => {
    const long = JSON.stringify([{ type: 'paragraph', content: [{ type: 'text', text: `Printer\n${'x'.repeat(200)}` }] }]);
    serve([
      message('parent', { note: long, authorName: 'Pat Parent' }),
      message('reply', { parent_comment_id: 'parent' }),
    ]);
    await open();
    expect(jumpLink('reply')).toHaveTextContent('Replying to Pat Parent');
    expect(jumpLink('reply')).toHaveTextContent(`Printer ${'x'.repeat(112)}…`);
    expect(jumpLink('reply')).not.toHaveTextContent('x'.repeat(113));
    expect(jumpLink('parent')).toBeNull();
    expect(item('parent')).not.toHaveTextContent('Replying to');
    expect(item('parent')).not.toHaveAttribute('tabindex');
  });

  it('labels a parent that has only attachments', async () => {
    serve([
      message('parent', { note: '', files: [{ fileId: 'file-a', fileName: 'log.txt', size: 3 }] as Message['files'] }),
      message('reply', { parent_comment_id: 'parent' }),
    ]);
    await open();
    expect(jumpLink('reply')).toHaveTextContent('Replying to Terry TechAttachment');
  });

  it('says an unavailable parent is unavailable and offers no jump', async () => {
    serve([message('reply', { parent_comment_id: 'deleted' })]);
    await open();
    expect(item('reply')).toHaveTextContent('Replying to a message that is no longer available.');
    expect(jumpLink('reply')).toBeNull();
  });

  it('focuses the parent without reloading, navigating or losing typed text', async () => {
    const scroll = vi.fn();
    Object.defineProperty(Element.prototype, 'scrollIntoView', { configurable: true, value: scroll });
    try {
      // The editor stand-in reads block JSON.
      const note = JSON.stringify([{ type: 'paragraph', content: [{ type: 'text', text: 'Original' }] }]);
      serve([message('parent'), message('reply', { parent_comment_id: 'parent', note })]);
      await open();
      const composer = await editor();
      await type('Half written');
      fireEvent.click(within(item('reply')).getByRole('button', { name: 'Edit' }));
      const edit = await waitFor(() => {
        const box = item('reply').querySelector('textarea');
        expect(box).not.toBeNull();
        return box!;
      });
      fireEvent.change(edit, { target: { value: 'Half edited' } });
      const href = window.location.href;

      fireEvent.click(jumpLink('reply')!);

      expect(item('parent')).toHaveFocus();
      expect(scroll.mock.contexts).toContain(item('parent'));
      expect(window.location.href).toBe(href);
      expect(composer.isConnected).toBe(true);
      expect(composer).toHaveValue('Half written');
      expect(edit.isConnected).toBe(true);
      expect(edit).toHaveValue('Half edited');
      expect(read).toHaveBeenCalledTimes(1);
      act(() => item('parent').blur());
      expect(item('parent')).not.toHaveAttribute('tabindex');
      // The edit is module state, so end it here.
      fireEvent.click(within(item('reply')).getByRole('button', { name: 'Cancel' }));
    } finally {
      Reflect.deleteProperty(Element.prototype, 'scrollIntoView');
    }
  });

  it('uses the drawer prefix for the anchor and the jump, leaving the page address alone', async () => {
    serve([message('parent'), message('reply', { parent_comment_id: 'parent' })]);
    render(
      <FeatureFlagBootstrapProvider initialFeatureFlags={serving}>
        <TicketConversationNavigator id="navigator" ticketId="ticket-a" isInDrawer>
          <textarea aria-label="Native ticket composer" />
        </TicketConversationNavigator>
      </FeatureFlagBootstrapProvider>,
    );
    await choose('Escalation');
    await screen.findByRole('region', { name: 'Escalation' });
    const href = window.location.href;
    expect(item('parent')).toBeNull();
    const reply = document.getElementById('navigator-comment-reply')!;
    fireEvent.click(within(reply).getByRole('button', { name: /^Replying to/ }));
    expect(document.getElementById('navigator-comment-parent')).toHaveFocus();
    expect(window.location.href).toBe(href);
    expect(read).toHaveBeenCalledTimes(1);
  });
});
