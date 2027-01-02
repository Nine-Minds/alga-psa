import React from 'react';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Conversation } from '@alga-psa/conversations';
import { FeatureFlagBootstrapProvider } from '@alga-psa/ui/capability/bootstrapContext';
import { nativeTicketDataSource } from '../../lib/nativeTicketDataSource';
import { composeTicketDataSource } from '../../lib/ticketDataSource';
import { TicketDataSourceProvider } from './TicketDataSourceContext';
import {
  canReadTicketConversationAnchor,
  getTicketConversationAttention,
  acknowledgeTicketConversationMessages,
  setTicketConversationFollowing,
  setTicketConversationStatus,
  createTicketConversation,
  getTicketConversationActivity,
  getTicketConversation,
  getTicketConversationCreationAudiences,
  listTicketConversations,
  type TicketConversationDetail,
} from '../../actions/ticketConversationActions';
import { TicketConversationNavigator } from './TicketConversationNavigator';

vi.mock('../../../../../ee/server/src/components/tickets/conversationToolbar', () => {
  throw new Error('Community loaded the Enterprise conversation toolbar');
});

vi.mock('../../actions/ticketConversationActions', () => ({
  canReadTicketConversationAnchor: vi.fn(),
  getTicketConversationAttention: vi.fn(),
  acknowledgeTicketConversationMessages: vi.fn(),
  setTicketConversationFollowing: vi.fn(),
  setTicketConversationStatus: vi.fn(),
  createTicketConversation: vi.fn(),
  getTicketConversationActivity: vi.fn(),
  getTicketConversation: vi.fn(),
  getTicketConversationCreationAudiences: vi.fn(),
  listTicketConversations: vi.fn(),
}));

const localesRoot = resolve(__dirname, '../../../../../server/public/locales/en');
const en = JSON.parse(readFileSync(resolve(localesRoot, 'features/tickets.json'), 'utf8')) as Record<string, unknown>;
const commonEn = JSON.parse(readFileSync(resolve(localesRoot, 'common.json'), 'utf8')) as Record<string, unknown>;

vi.mock('next/navigation', async (importOriginal) => ({
  ...await importOriginal<typeof import('next/navigation')>(),
  useRouter: () => ({ push: vi.fn(), back: vi.fn() }),
}));

vi.mock('@alga-psa/ui/lib/i18n/client', () => ({
  useTranslation: (namespace?: string) => ({
    t: (key: string, options?: Record<string, unknown>) => {
      if (typeof options?.count === 'number') key += options.count === 1 ? '_one' : '_other';
      const [source, path] = key.startsWith('common:') ? [commonEn, key.slice('common:'.length)]
        : [namespace === 'common' ? commonEn : en, key];
      const translated = path.split('.').reduce<unknown>(
        (data, part) => (data as Record<string, unknown>)?.[part], source,
      );
      return typeof translated === 'string'
        ? translated.replace(/{{(\w+)}}/g, (match, variable: string) => String(options?.[variable] ?? match))
        : key;
    },
  }),
  useFormatters: () => ({ formatDate: (date: string) => date }),
}));

const closed = { 'capability:ticket-conversations': false, 'capability:ticket-conversations:admit': false };
const admitted = { ...closed, 'capability:ticket-conversations:admit': true };
const serving = { ...closed, 'capability:ticket-conversations': true };
const attention = vi.mocked(getTicketConversationAttention);
const acknowledge = vi.mocked(acknowledgeTicketConversationMessages);
const follow = vi.mocked(setTicketConversationFollowing);
const status = vi.mocked(setTicketConversationStatus);
const list = vi.mocked(listTicketConversations);
const read = vi.mocked(getTicketConversation);
const audiences = vi.mocked(getTicketConversationCreationAudiences);
const create = vi.mocked(createTicketConversation);
const activity = vi.mocked(getTicketConversationActivity);
const canReadAnchor = vi.mocked(canReadTicketConversationAnchor);

function row(conversationId: string, name: string, audience: Conversation['audience'] = 'organization_private'): Conversation {
  return {
    conversationId, name, audience, ownerId: 'ticket-a', ownerType: 'ticket', tenant: 'tenant-a',
    kind: 'internal', kindRegistered: true, status: 'open', revision: 1, attentionVersion: 0,
    createdBy: 'technician-a', createdAt: '2026-12-24T12:00:00.000Z', updatedAt: '2026-12-24T12:00:00.000Z',
    canPost: true,
  };
}

function detail(conversation: Conversation, note?: string): TicketConversationDetail {
  return {
    conversation,
    messages: note ? [{
      comment_id: 'message-a', thread_id: 'thread-a', parent_comment_id: null, user_id: 'technician-a',
      note, markdown_content: null, created_at: conversation.createdAt,
    }] : [],
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

const privateRow = row('conversation-a', 'Escalation');
const sharedRow = row('conversation-b', 'Triage', 'shared_it');

const alternateDataSource = composeTicketDataSource(nativeTicketDataSource, { kind: 'alternate' });

function view(flags: Record<string, boolean>, ticketId = 'ticket-a', native = true, isInDrawer = false, readOnly = false) {
  const content = (
    <TicketConversationNavigator id="ticket-navigator" ticketId={ticketId} isInDrawer={isInDrawer} readOnly={readOnly}>
      <textarea aria-label="Native ticket composer" defaultValue="Unsent draft" />
    </TicketConversationNavigator>
  );
  return (
    <FeatureFlagBootstrapProvider initialFeatureFlags={flags}>
      {native ? content : <TicketDataSourceProvider dataSource={alternateDataSource}>{content}</TicketDataSourceProvider>}
    </FeatureFlagBootstrapProvider>
  );
}

// Radix focuses and scrolls the selected item when it opens the options.
const originalScrollIntoView = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollIntoView');
beforeAll(() => {
  Object.defineProperty(Element.prototype, 'scrollIntoView', { configurable: true, value: () => {} });
});
afterAll(() => {
  if (originalScrollIntoView) Object.defineProperty(Element.prototype, 'scrollIntoView', originalScrollIntoView);
  else Reflect.deleteProperty(Element.prototype, 'scrollIntoView');
});

beforeEach(() => {
  vi.resetAllMocks();
  window.history.replaceState(null, '', '/msp/tickets/ticket-a?returnFilters=example');
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({ width: 720 } as DOMRect);
  list.mockResolvedValue([]);
  audiences.mockResolvedValue([]);
  read.mockResolvedValue(null);
  activity.mockResolvedValue([]);
  canReadAnchor.mockResolvedValue(false);
  attention.mockResolvedValue([]);
  acknowledge.mockResolvedValue({ ok: true });
});

describe('S15 ticket conversation navigator', () => {
  it.each([
    ['unresolved', {}],
    ['closed or killed', closed],
  ])('preserves the native composer while %s without fetching named data', (_label, flags) => {
    render(view(flags));
    expect(screen.getByRole('textbox', { name: 'Native ticket composer' })).toHaveValue('Unsent draft');
    expect(screen.queryByRole('navigation', { name: 'Conversations' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'New conversation' })).toBeNull();
    expect(attention).not.toHaveBeenCalled();
    expect(list).not.toHaveBeenCalled();
    expect(audiences).not.toHaveBeenCalled();
  });

  it.each([
    ['alternate data source', 'ticket-a', false],
    ['ticket without an ID', '', true],
  ])('does not fetch named data for %s', (_label, ticketId, native) => {
    render(view(admitted, ticketId, native));
    expect(attention).not.toHaveBeenCalled();
    expect(list).not.toHaveBeenCalled();
    expect(audiences).not.toHaveBeenCalled();
  });

  it('shows only permitted creation on an admitted plain ticket', async () => {
    audiences.mockResolvedValue(['organization_private']);
    render(view(admitted));
    expect(await screen.findByRole('button', { name: 'New conversation' })).toBeVisible();
    expect(screen.queryByRole('navigation', { name: 'Conversations' })).toBeNull();
    expect(list).toHaveBeenCalledExactlyOnceWith('ticket-a');
    expect(attention).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'New conversation' }));
    const audience = screen.getByRole('combobox', { name: 'Audience' });
    expect(audience).toHaveTextContent('Your organization');
    fireEvent.keyDown(audience, { key: 'ArrowDown' });
    expect(await screen.findByRole('option', { name: 'Your organization' })).toBeVisible();
    expect(screen.queryByRole('option', { name: 'Your organization and client IT' })).toBeNull();
    fireEvent.keyDown(screen.getByRole('listbox'), { key: 'Escape' });
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.getByRole('textbox', { name: 'Native ticket composer' })).toHaveValue('Unsent draft');
    expect(create).not.toHaveBeenCalled();
    expect(activity).not.toHaveBeenCalled();
    expect(canReadAnchor).not.toHaveBeenCalled();
  });

  it('keeps unreadable conversations out of the navigator and shows only server-readable rows', async () => {
    // The list action is the authorization boundary. The private row is absent from its response.
    list.mockResolvedValue([sharedRow]);
    render(view(serving));
    const nav = await screen.findByRole('navigation', { name: 'Conversations' });
    expect(within(nav).getAllByRole('button').map((button) => button.textContent)).toEqual([
      'Ticket', 'Triage · Internal · Your organization and client IT', 'All activity',
    ]);
    expect(screen.queryByText(privateRow.name)).toBeNull();
    expect(screen.queryByRole('button', { name: 'New conversation' })).toBeNull();
    expect(audiences).not.toHaveBeenCalled();
  });

  it('keeps the Enterprise toolbar inert while Community conversations are admitted', async () => {
    list.mockResolvedValue([sharedRow]);
    read.mockResolvedValue(detail(sharedRow));
    render(view(admitted));
    fireEvent.click(await screen.findByRole('button', { name: /^Triage/ }));
    expect(await screen.findByRole('heading', { name: 'Triage' })).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Synthesize' })).toBeNull();
  });

  it('keeps the native experience when serving a ticket with no readable rows', async () => {
    render(view(serving));
    await waitFor(() => expect(screen.queryByRole('status')).toBeNull());
    expect(screen.queryByRole('navigation')).toBeNull();
    expect(screen.queryByRole('button')).toBeNull();
    expect(screen.getByRole('textbox')).toBeVisible();
  });

  it('validates, submits once, retries the same operation, refreshes and selects', async () => {
    audiences.mockResolvedValue(['shared_it', 'organization_private']);
    const first = deferred<Awaited<ReturnType<typeof createTicketConversation>>>();
    const created = { ...privateRow, audience: sharedRow.audience };
    create.mockReturnValueOnce(first.promise).mockResolvedValueOnce({ ok: true, conversation: created });
    read.mockResolvedValue(detail(created));
    list.mockResolvedValueOnce([]).mockResolvedValueOnce([created]);
    render(view(admitted));

    fireEvent.click(await screen.findByRole('button', { name: 'New conversation' }));
    const audience = screen.getByRole('combobox', { name: 'Audience' });
    expect(audience).toHaveTextContent('Your organization');
    fireEvent.keyDown(audience, { key: 'ArrowDown' });
    fireEvent.click(await screen.findByRole('option', { name: 'Your organization and client IT' }));
    expect(audience).toHaveTextContent('Your organization and client IT');

    const form = screen.getByRole('textbox', { name: 'Name' }).closest('form')!;
    fireEvent.submit(form);
    expect(screen.getByRole('alert')).toHaveTextContent('1 to 160');
    fireEvent.change(screen.getByRole('textbox', { name: 'Name' }), { target: { value: 'é'.repeat(161) } });
    fireEvent.submit(form);
    expect(create).not.toHaveBeenCalled();

    fireEvent.change(screen.getByRole('textbox', { name: 'Name' }), { target: { value: '  Escalation  ' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create' }));
    fireEvent.submit(form);
    await waitFor(() => expect(create).toHaveBeenCalledExactlyOnceWith('ticket-a', {
      name: 'Escalation', audience: 'shared_it', creationOperationId: expect.stringMatching(/^[a-f0-9-]{36}$/),
    }));
    await act(async () => first.resolve({ ok: false, code: 'CONVERSATION_UNAVAILABLE' }));
    expect(screen.getByRole('alert')).toHaveTextContent('Could not create the conversation');
    fireEvent.submit(form);
    const operation = create.mock.calls[0][1];
    await waitFor(() => expect(create.mock.calls[1]).toEqual(['ticket-a', operation]));
    expect(await screen.findByRole('heading', { name: 'Escalation' })).toBeVisible();
    expect(await screen.findByText('No messages yet.')).toBeVisible();
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(list).toHaveBeenCalledTimes(2);
  });

  it('uses a labelled selector in a narrow container', async () => {
    vi.mocked(HTMLElement.prototype.getBoundingClientRect).mockReturnValue({ width: 340 } as DOMRect);
    list.mockResolvedValue([sharedRow]);
    read.mockResolvedValue(detail(sharedRow));
    render(view(serving));
    const selector = await screen.findByRole('combobox', { name: 'Conversations' });
    expect(selector).toHaveTextContent('Ticket');
    expect(screen.queryByRole('navigation')).toBeNull();
    fireEvent.keyDown(selector, { key: 'ArrowDown' });
    expect(await screen.findByRole('option', { name: 'All activity' })).toBeVisible();
    const option = await screen.findByRole('option', { name: 'Triage · Internal · Your organization and client IT' });
    fireEvent.click(option);
    expect(await screen.findByRole('heading', { name: 'Triage' })).toBeVisible();
  });

  it('drops late results after switching conversations, tickets or capability state', async () => {
    const slowRead = deferred<TicketConversationDetail>();
    const slowList = deferred<Conversation[]>();
    list.mockResolvedValueOnce([privateRow, sharedRow]).mockReturnValueOnce(slowList.promise).mockResolvedValueOnce([]);
    read.mockReturnValueOnce(slowRead.promise).mockResolvedValueOnce(detail(sharedRow, JSON.stringify([
      { type: 'paragraph', content: [{ type: 'text', text: 'Shared message' }] },
    ])));
    const page = render(view(serving));
    const nativeComposer = screen.getByRole('textbox');
    fireEvent.click(await screen.findByRole('button', { name: /Escalation/ }));
    expect(screen.getByText('Loading messages…')).toBeVisible();
    expect(nativeComposer).not.toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: /Triage/ }));
    expect(await screen.findByText('Shared message')).toBeVisible();
    // The read-only message body is itself a textbox once its viewer loads; no composer may be offered.
    expect(screen.queryAllByRole('textbox').filter((box) => box.getAttribute('contenteditable') !== 'false')).toEqual([]);
    await act(async () => slowRead.resolve(detail(privateRow, 'Late private message')));
    expect(screen.queryByText('Late private message')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Ticket' }));
    expect(screen.getByRole('textbox')).toBe(nativeComposer);
    page.rerender(view(serving, 'ticket-b'));
    expect(screen.queryByText(/Triage/)).toBeNull();
    page.rerender(view(serving, 'ticket-c'));
    await act(async () => slowList.resolve([privateRow]));
    expect(screen.queryByText(/Escalation/)).toBeNull();
    page.rerender(view(closed, 'ticket-c'));
    expect(nativeComposer).toBeVisible();
    expect(list).toHaveBeenCalledTimes(3);
  });

  it('removes a selected conversation when the capability closes', async () => {
    list.mockResolvedValue([privateRow]);
    read.mockResolvedValue(detail(privateRow, 'Internal message'));
    const page = render(view(serving));
    fireEvent.click(await screen.findByRole('button', { name: /Escalation/ }));
    expect(await screen.findByText('Internal message')).toBeVisible();

    page.rerender(view(closed));
    expect(screen.queryByText('Internal message')).toBeNull();
    expect(screen.queryByText(/Escalation/)).toBeNull();
    expect(screen.getByRole('textbox')).toBeVisible();
    expect(list).toHaveBeenCalledTimes(1);
  });

  it('clears all cached names when a previously selectable unanchored destination is revoked', async () => {
    const secondPrivateRow = row('conversation-c', 'Dispatch notes');
    const refreshed = deferred<Conversation[]>();
    const initialRows = [privateRow, secondPrivateRow, sharedRow];
    let authorizedRows = initialRows;
    list.mockResolvedValueOnce(initialRows).mockReturnValueOnce(refreshed.promise);
    read.mockImplementation(async (_ticketId, id) => {
      const conversation = authorizedRows.find(({ conversationId }) => conversationId === id);
      return conversation ? detail(conversation, 'Discussion text') : null;
    });
    render(view(serving));
    const revokedChoice = await screen.findByRole('button', { name: /Escalation/ });
    expect(screen.getByRole('button', { name: /Dispatch notes/ })).toBeVisible();
    expect(screen.getByRole('button', { name: /Triage/ })).toBeVisible();

    authorizedRows = [sharedRow];
    fireEvent.click(revokedChoice);
    const unavailable = await screen.findByRole('alert');
    expect(unavailable).toHaveTextContent(/^This conversation is unavailable\.$/);
    expect(screen.queryByText(/Escalation|Dispatch notes|Triage|Discussion text/)).toBeNull();
    expect(screen.queryByRole('textbox')).toBeNull();
    expect(list).toHaveBeenCalledTimes(2);
    expect(read).toHaveBeenCalledExactlyOnceWith('ticket-a', privateRow.conversationId, undefined);

    await act(async () => refreshed.resolve(authorizedRows));
    expect(screen.getByRole('button', { name: /Triage/ })).toBeVisible();
    expect(screen.queryByText(/Escalation|Dispatch notes|Discussion text/)).toBeNull();
    expect(screen.getByRole('alert')).toBe(unavailable);
    expect(location.search).toContain('conversation=conversation-a');
    expect(read).toHaveBeenCalledTimes(1);
    expect(list).toHaveBeenCalledTimes(2);

    fireEvent.click(screen.getByRole('button', { name: 'Back to ticket' }));
    expect(screen.getByRole('textbox')).toBeVisible();
  });

  it('keeps the ticket stream available after a list failure and supports retry', async () => {
    list.mockRejectedValueOnce(new Error('raw-id-or-internal-error')).mockResolvedValueOnce([sharedRow]);
    render(view(serving));
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not load conversations');
    expect(screen.queryByText('raw-id-or-internal-error')).toBeNull();
    expect(screen.getByRole('textbox')).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByRole('button', { name: /Triage/ })).toBeVisible();
  });
});

const mainActivity = {
  commentId: 'main-message', conversationId: null, conversationName: null,
  note: 'Main stream entry', markdownContent: null, createdAt: '2026-12-24T10:00:00.000Z',
};
const namedActivity = {
  commentId: 'message-a', conversationId: sharedRow.conversationId, conversationName: sharedRow.name,
  note: 'Named entry', markdownContent: null, createdAt: '2026-12-24T12:00:00.000Z',
};

describe('S17 ticket conversation destinations', () => {
  it('pushes distinct selections, responds to Back and Forward and restores on remount', async () => {
    list.mockResolvedValue([sharedRow]);
    read.mockResolvedValue(detail(sharedRow, 'Named entry'));
    const page = render(view(serving));
    const choice = await screen.findByRole('button', { name: /Triage/ });
    const initialLength = history.length;
    fireEvent.click(choice);
    expect(await screen.findByRole('heading', { name: 'Triage' })).toBeVisible();
    fireEvent.click(choice);
    expect(history.length).toBe(initialLength + 1);
    expect(location.search).toBe('?returnFilters=example&conversation=conversation-b');

    fireEvent.click(screen.getByRole('button', { name: 'All activity' }));
    expect(await screen.findByRole('heading', { name: 'All activity' })).toBeVisible();
    act(() => history.back());
    expect(await screen.findByRole('heading', { name: 'Triage' })).toBeVisible();
    expect(location.search).toContain('conversation=conversation-b');
    act(() => history.forward());
    expect(await screen.findByRole('heading', { name: 'All activity' })).toBeVisible();
    expect(location.search).toContain('conversation=all');
    page.unmount();
    render(view(serving));
    expect(await screen.findByRole('heading', { name: 'All activity' })).toBeVisible();
  });

  it.each([false, true])('follows activity Reply and focuses the source message (drawer=%s)', async (drawer) => {
    if (drawer) history.replaceState(null, '', '/msp/tickets/ticket-a?conversation=unknown#comment-nope');
    list.mockResolvedValue([sharedRow]);
    activity.mockResolvedValue([mainActivity, namedActivity]);
    read.mockResolvedValue(detail(sharedRow, 'Named entry'));
    const hostHref = location.href;
    const initialLength = history.length;
    const page = render(view(serving, 'ticket-a', true, drawer));
    const native = screen.getByRole('textbox');
    fireEvent.change(native, { target: { value: 'Keep this draft' } });
    fireEvent.click(await screen.findByRole('button', { name: 'All activity' }));
    const feed = await screen.findByRole('region', { name: 'All activity' });
    const rows = within(feed).getAllByRole('listitem');
    expect(rows[0]).toHaveTextContent('Ticket');
    expect(rows[0]).toHaveTextContent('Main stream entry');
    expect(rows[1]).toHaveTextContent('Triage');
    expect(within(feed).getAllByRole('button').map((button) => button.textContent)).toEqual(['Reply', 'Reply']);
    expect(native).not.toBeVisible();
    fireEvent.click(within(rows[1]).getByRole('button', { name: 'Reply' }));
    const source = within(await screen.findByRole('region', { name: 'Triage' })).getByRole('listitem');
    expect(source).toHaveTextContent('Named entry');
    expect(source).toHaveAttribute('aria-current', 'true');
    expect(source).toHaveFocus();
    if (!drawer) {
      expect(location.hash).toBe('#comment-message-a');
      expect(location.search).toContain('conversation=conversation-b');
    }
    fireEvent.click(screen.getByRole('button', { name: 'Ticket' }));
    expect(native).toBeVisible();
    expect(native).toHaveValue('Keep this draft');
    page.unmount();
    if (drawer) {
      expect(location.href).toBe(hostHref);
      expect(history.length).toBe(initialLength);
    } else {
      expect(location.search).toBe('?returnFilters=example');
      expect(location.hash).toBe('');
    }
  });

  it('shows the files of an attachment-only message in All activity', async () => {
    history.replaceState(null, '', '/msp/tickets/ticket-a?conversation=all');
    list.mockResolvedValue([sharedRow]);
    activity.mockResolvedValue([{
      ...namedActivity, note: JSON.stringify([{ type: 'paragraph', content: [] }]),
      files: [{ fileId: 'file-a', fileName: 'diagnostics.log', size: 2048 }],
    }]);
    render(view(serving));
    const feed = await screen.findByRole('region', { name: 'All activity' });
    const link = await within(feed).findByRole('link', { name: 'diagnostics.log (2 KB)' });
    expect(link).toHaveAttribute('href', '/api/conversation-files/file-a');
    expect(link).toHaveAttribute('download', 'diagnostics.log');
    expect(link).toHaveAttribute('id', 'ticket-navigator-activity-message-a-file-file-a');
  });

  it.each([
    ['a named conversation', '?conversation=conversation-b'],
    ['All activity', '?conversation=all'],
  ])('names a refused reply file in %s', async (_where, search) => {
    history.replaceState(null, '', `/msp/tickets/ticket-a${search}`);
    const refusedFiles = [{ name: 'setup.exe', reason: 'type' as const }];
    const named = detail(sharedRow, 'See the attached files.');
    list.mockResolvedValue([sharedRow]);
    read.mockResolvedValue({ ...named, messages: named.messages.map((message) => ({ ...message, refusedFiles })) });
    activity.mockResolvedValue([{ ...namedActivity, refusedFiles }]);
    render(view(serving));
    expect(await screen.findByText('setup.exe: this file type is not allowed.')).toBeVisible();
    expect(screen.getByText('Files not accepted:')).toBeVisible();
  });

  it('links a main message’s ticket documents to the documents route and shows no empty body', async () => {
    history.replaceState(null, '', '/msp/tickets/ticket-a?conversation=all');
    list.mockResolvedValue([sharedRow]);
    activity.mockResolvedValue([{
      ...mainActivity, note: JSON.stringify([{ type: 'paragraph', content: [] }]), markdownContent: null,
      files: [{ fileId: 'file-a', fileName: 'diagnostics.log', size: 2048, source: 'document' as const }],
    }]);
    render(view(serving));
    const feed = await screen.findByRole('region', { name: 'All activity' });
    const link = await within(feed).findByRole('link', { name: 'diagnostics.log (2 KB)' });
    expect(link).toHaveAttribute('href', '/api/documents/download/file-a');
    expect(link).toHaveAttribute('download', 'diagnostics.log');
    expect(within(feed).getAllByRole('link')).toHaveLength(1);
    expect(feed.querySelector('.bn-editor, .prose')).toBeNull();
  });

  it.each(['?conversation=arbitrary', '?conversation=', '?conversation=all', '?conversation=a&conversation=b',
    '#comment-unknown', '#comment-%ZZ', '?conversation=arbitrary#comment-unknown',
  ])('uses the same neutral presentation without readable rows for %s', async (suffix) => {
    history.replaceState(null, '', `/msp/tickets/ticket-a${suffix}`);
    render(view(serving));
    expect(await screen.findByRole('alert')).toHaveTextContent(/^This conversation is unavailable\.$/);
    expect(screen.queryByRole('heading')).toBeNull();
    expect(screen.queryByRole('textbox')).toBeNull();
    expect(read).not.toHaveBeenCalled();
    expect(activity).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Back to ticket' }));
    expect(screen.getByRole('textbox')).toBeVisible();
  });

  it('does not present named message contents while resolving a missing named anchor', async () => {
    history.replaceState(null, '', '?conversation=conversation-b#comment-missing');
    list.mockResolvedValue([sharedRow]);
    read.mockResolvedValue(detail(sharedRow, 'Some other message'));
    render(view(serving));
    expect(await screen.findByRole('alert')).toHaveTextContent('This conversation is unavailable.');
    expect(screen.queryByRole('heading')).toBeNull();
    expect(screen.queryByText('Some other message')).toBeNull();
  });

  it.each([false, true])('revalidates a missing named message without disclosing stale metadata (revoked=%s)', async (revoked) => {
    history.replaceState(null, '', '?conversation=conversation-a#comment-missing');
    const refreshed = deferred<Conversation[]>();
    list.mockResolvedValueOnce([privateRow, sharedRow]).mockReturnValueOnce(refreshed.promise);
    read.mockResolvedValue(null);
    render(view(serving));

    expect(await screen.findByRole('alert')).toHaveTextContent('This conversation is unavailable.');
    expect(screen.queryByRole('button', { name: /Escalation/ })).toBeNull();
    expect(list).toHaveBeenCalledTimes(2);
    await act(async () => refreshed.resolve(revoked ? [sharedRow] : [privateRow, sharedRow]));

    expect(Boolean(screen.queryByRole('button', { name: /Escalation/ }))).toBe(!revoked);
    expect(screen.getByRole('alert')).toHaveTextContent('This conversation is unavailable.');
    expect(read).toHaveBeenCalledTimes(1);
  });

  it('keeps a newer history selection when the authorized list finishes refreshing', async () => {
    const refreshed = deferred<Conversation[]>();
    list.mockResolvedValueOnce([privateRow, sharedRow]).mockReturnValueOnce(refreshed.promise);
    read.mockResolvedValueOnce(null).mockResolvedValueOnce(detail(sharedRow, 'Still readable'));
    render(view(serving));
    fireEvent.click(await screen.findByRole('button', { name: /Escalation/ }));
    expect(await screen.findByRole('alert')).toHaveTextContent('This conversation is unavailable.');

    act(() => {
      history.pushState(null, '', '?conversation=conversation-b');
      window.dispatchEvent(new PopStateEvent('popstate'));
    });
    await act(async () => refreshed.resolve([sharedRow]));
    expect(await screen.findByRole('heading', { name: 'Triage' })).toBeVisible();
    expect(screen.getByText('Still readable')).toBeVisible();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(location.search).toBe('?conversation=conversation-b');
    expect(read.mock.calls).toEqual([
      ['ticket-a', privateRow.conversationId, undefined],
      ['ticket-a', sharedRow.conversationId, undefined],
    ]);
    expect(list).toHaveBeenCalledTimes(2);
  });

  it('refreshes the navigator after an unavailable All activity anchor and reloads only readable activity', async () => {
    history.replaceState(null, '', '?conversation=all#comment-revoked');
    list.mockResolvedValueOnce([privateRow, sharedRow]).mockResolvedValueOnce([sharedRow]);
    activity.mockResolvedValueOnce(null).mockResolvedValueOnce([mainActivity, namedActivity]);
    render(view(serving));

    expect(await screen.findByRole('alert')).toHaveTextContent('This conversation is unavailable.');
    expect(await screen.findByRole('button', { name: /Triage/ })).toBeVisible();
    expect(screen.queryByRole('button', { name: /Escalation/ })).toBeNull();
    expect(list).toHaveBeenCalledTimes(2);
    expect(activity).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('button', { name: 'Back to ticket' }));
    fireEvent.click(screen.getByRole('button', { name: 'All activity' }));
    expect(await screen.findByRole('region', { name: 'All activity' })).toHaveTextContent('Named entry');
    expect(screen.queryByText(/Escalation/)).toBeNull();
    expect(activity).toHaveBeenLastCalledWith('ticket-a', undefined);
  });

  it('handles main-stream targets and ignores a late result after leaving the anchor', async () => {
    history.replaceState(null, '', '#comment-main-message');
    canReadAnchor.mockResolvedValueOnce(true);
    render(view(admitted));
    expect(await screen.findByRole('textbox')).toBeVisible();
    expect(canReadAnchor).toHaveBeenCalledExactlyOnceWith('ticket-a', 'main-message');

    const late = deferred<boolean>();
    canReadAnchor.mockReturnValueOnce(late.promise);
    act(() => {
      history.pushState(null, '', '#comment-other');
      window.dispatchEvent(new HashChangeEvent('hashchange'));
    });
    expect(await screen.findByText('Loading messages…')).toBeVisible();
    act(() => {
      history.pushState(null, '', location.pathname);
      window.dispatchEvent(new HashChangeEvent('hashchange'));
    });
    await act(async () => late.resolve(false));
    expect(screen.getByRole('textbox')).toBeVisible();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('does not put a late creation result into the next ticket URL', async () => {
    const pending = deferred<Awaited<ReturnType<typeof createTicketConversation>>>();
    audiences.mockResolvedValue(['organization_private']);
    create.mockReturnValueOnce(pending.promise);
    render(view(admitted));
    fireEvent.click(await screen.findByRole('button', { name: 'New conversation' }));
    fireEvent.change(screen.getByRole('textbox', { name: 'Name' }), { target: { value: privateRow.name } });
    fireEvent.click(screen.getByRole('button', { name: 'Create' }));
    await waitFor(() => expect(create).toHaveBeenCalledOnce());

    // The browser changes location before the next page finishes rendering.
    act(() => {
      history.pushState(null, '', '/msp/tickets/ticket-b?returnFilters=next');
      window.dispatchEvent(new PopStateEvent('popstate'));
    });
    await act(async () => pending.resolve({ ok: true, conversation: privateRow }));
    expect(location.pathname).toBe('/msp/tickets/ticket-b');
    expect(location.search).toBe('?returnFilters=next');
  });

  it('retries operational failures without revealing raw errors', async () => {
    history.replaceState(null, '', '?conversation=all');
    list.mockResolvedValue([sharedRow]);
    activity.mockRejectedValueOnce(new Error('private backend detail')).mockResolvedValueOnce([namedActivity]);
    render(view(serving));
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not load messages.');
    expect(screen.queryByText('private backend detail')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('Named entry')).toBeVisible();
  });

  it('ignores S17 links when admission and continued service are closed', () => {
    history.replaceState(null, '', '?conversation=all#comment-main-message');
    render(view(closed));
    expect(screen.getByRole('textbox')).toBeVisible();
    expect(list).not.toHaveBeenCalled();
    expect(activity).not.toHaveBeenCalled();
    expect(canReadAnchor).not.toHaveBeenCalled();
    expect(location.search).toBe('?conversation=all');
  });
});

describe('S18 ticket conversation attention', () => {
  const a = { conversationId: privateRow.conversationId, unreadCount: 2, hasDraft: true, status: 'done', follow: 'on', readPosition: 0 } as const;
  const b = { conversationId: sharedRow.conversationId, unreadCount: 1, hasDraft: false, status: 'open', follow: 'off', readPosition: 0 } as const;
  const chooseA = () => screen.findByRole('button', { name: /^Escalation/ });
  const chooseB = () => screen.findByRole('button', { name: /^Triage/ });

  beforeEach(() => {
    list.mockResolvedValue([privateRow, sharedRow]);
    attention.mockResolvedValue([a, b]);
  });

  it('shows all indicators together and refreshes from the server after acknowledging only displayed IDs', async () => {
    const displayed = detail(privateRow, 'Displayed A message');
    displayed.messages.push({ ...displayed.messages[0], comment_id: 'message-a-2', note: 'Second A message' });
    read.mockResolvedValue(displayed);
    acknowledge.mockImplementation(async () => {
      expect(screen.getByText('Second A message')).toBeVisible();
      attention.mockResolvedValue([{ ...a, unreadCount: 1 }, b]);
      return { ok: true };
    });
    render(view(serving));
    expect(await screen.findByRole('button', { name: /Escalation.*2 unread.*Draft.*Done/ })).toBeVisible();
    expect(screen.getByRole('button', { name: 'Ticket' })).toBeVisible();
    expect(await chooseB()).toHaveTextContent('1 unread');
    expect(acknowledge).not.toHaveBeenCalled();

    fireEvent.click(await chooseA());
    await waitFor(() => expect(acknowledge).toHaveBeenCalledExactlyOnceWith('ticket-a', privateRow.conversationId, ['message-a', 'message-a-2']));
    expect(await screen.findByRole('button', { name: /Escalation.*1 unread.*Draft.*Done/ })).toBeVisible();
    expect(await chooseB()).toHaveTextContent('1 unread');
    expect(attention.mock.calls).toEqual([['ticket-a'], ['ticket-a']]);
  });

  it('leaves unread state alone in All activity', async () => {
    activity.mockResolvedValue([mainActivity, namedActivity]);
    render(view(serving));
    fireEvent.click(await screen.findByRole('button', { name: 'All activity' }));
    const feed = await screen.findByRole('region', { name: 'All activity' });
    expect(within(feed).getByText('Named entry')).toBeVisible();
    expect(within(feed).queryByRole('button', { name: /Follow|Unfollow|Mark done|Reopen/ })).toBeNull();
    expect(await chooseB()).toHaveTextContent('1 unread');
    expect(acknowledge).not.toHaveBeenCalled();
  });

  it('keeps indicators in the narrow selector', async () => {
    vi.mocked(HTMLElement.prototype.getBoundingClientRect).mockReturnValue({ width: 300 } as DOMRect);
    render(view(serving));
    fireEvent.keyDown(await screen.findByRole('combobox', { name: 'Conversations' }), { key: 'ArrowDown' });
    expect(await screen.findByRole('option', { name: /Escalation.*2 unread.*Draft.*Done/ })).toBeVisible();
    expect(screen.getByRole('option', { name: 'Ticket' })).toBeVisible();
  });

  it('ignores delayed results across selection and ticket changes, failures and unavailable reads', async () => {
    const staleA = deferred<TicketConversationDetail>();
    const staleB = deferred<TicketConversationDetail>();
    read.mockReturnValueOnce(staleA.promise).mockRejectedValueOnce(new Error('read failed'))
      .mockResolvedValueOnce(null).mockReturnValueOnce(staleB.promise);
    const rendered = render(view(serving));
    fireEvent.click(await chooseA());
    fireEvent.click(await chooseB());
    expect(await screen.findByRole('alert')).toBeVisible();
    await act(async () => staleA.resolve(detail(privateRow, 'Stale message A')));
    expect(screen.queryByText('Stale message A')).toBeNull();
    fireEvent.click(await chooseA());
    await waitFor(() => expect(screen.queryByRole('button', { name: /^Escalation/ })).toBeNull());
    fireEvent.click(await chooseB());
    rendered.rerender(view(serving, 'ticket-b'));
    await act(async () => staleB.resolve(detail(sharedRow, 'Stale message B')));
    expect(screen.queryByText('Stale message B')).toBeNull();
    expect(acknowledge).not.toHaveBeenCalled();
  });

  it('persists follow and status changes, ignores duplicates and keeps selection on failure', async () => {
    read.mockResolvedValue(detail(privateRow));
    const pending = deferred<Awaited<ReturnType<typeof setTicketConversationFollowing>>>();
    follow.mockReturnValueOnce(pending.promise);
    render(view(serving));
    fireEvent.click(await chooseA());
    const unfollow = await screen.findByRole('button', { name: 'Unfollow' });
    fireEvent.click(unfollow);
    fireEvent.click(unfollow);
    expect(unfollow).toBeDisabled();
    await waitFor(() => expect(follow).toHaveBeenCalledExactlyOnceWith('ticket-a', a.conversationId, false));
    attention.mockResolvedValue([{ ...a, follow: 'off' }, b]);
    await act(async () => pending.resolve({ ok: true }));
    expect(attention).toHaveBeenCalledTimes(2);

    follow.mockResolvedValueOnce({ ok: false, code: 'CONVERSATION_UNAVAILABLE' });
    fireEvent.click(await screen.findByRole('button', { name: 'Follow' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not update the conversation');
    expect(await chooseA()).toHaveAttribute('aria-current', 'true');
    follow.mockImplementationOnce(async () => {
      attention.mockResolvedValue([a, b]);
      return { ok: true };
    });
    fireEvent.click(screen.getByRole('button', { name: 'Follow' }));
    expect(await screen.findByRole('button', { name: 'Unfollow' })).toBeEnabled();
    expect(follow).toHaveBeenLastCalledWith('ticket-a', a.conversationId, true);

    status.mockImplementation(async (_ticketId, _conversationId, next) => {
      attention.mockResolvedValue([{ ...a, status: next }, b]);
      return { ok: true };
    });
    fireEvent.click(screen.getByRole('button', { name: 'Reopen' }));
    const markDone = await screen.findByRole('button', { name: 'Mark done' });
    expect(markDone).toBeEnabled();
    expect(status).toHaveBeenLastCalledWith('ticket-a', a.conversationId, 'open');
    expect(await chooseA()).not.toHaveAccessibleName(/ · Done$/);
    fireEvent.click(markDone);
    expect(await screen.findByRole('button', { name: 'Reopen' })).toBeEnabled();
    expect(status).toHaveBeenLastCalledWith('ticket-a', a.conversationId, 'done');
    expect(await chooseA()).toHaveAccessibleName(/ · Done$/);
    expect(read).toHaveBeenCalledTimes(1);
  });

  it.each([true, false])('honors reader permissions and read-only layouts (readOnly=%s)', async (readOnly) => {
    read.mockResolvedValue(detail({ ...privateRow, canPost: false }));
    render(view(serving, 'ticket-a', true, false, readOnly));
    fireEvent.click(await chooseA());
    expect(await screen.findByText('No messages yet.')).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Reopen' })).toBeNull();
    if (readOnly) expect(screen.queryByRole('button', { name: 'Unfollow' })).toBeNull();
    else expect(screen.getByRole('button', { name: 'Unfollow' })).toBeVisible();
  });
});
