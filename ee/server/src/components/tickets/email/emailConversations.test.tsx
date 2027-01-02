// @vitest-environment jsdom
/** S27: the Pro email screens, against in-memory actions. The server rules are covered in
 * emailConversationStorage.integration.test.ts. */
import React from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Conversation, ConversationDraftPayload } from '@alga-psa/conversations';
import { FeatureFlagBootstrapProvider } from '@alga-psa/ui/capability/bootstrapContext';
import { NewTicketConversationDialog } from '@alga-psa/tickets/components/ticket/NewTicketConversationDialog';
import { TicketConversationNavigator } from '@alga-psa/tickets/components/ticket/TicketConversationNavigator';
import type { ConversationComposerProps } from '@alga-psa/tickets/components/ticket/conversation/composerTypes';
import * as conversationActions from '@alga-psa/tickets/actions/ticketConversationActions';
import * as emailActions from '../../../lib/emailConversations/actions';
import EmailConversationComposer from './EmailConversationComposer';
import EmailMessageStatus from './EmailMessageStatus';

vi.mock('@enterprise/components/tickets/emailConversations', () => import('../emailConversations'));
vi.mock('../../../lib/emailConversations/actions', () => ({
  getEmailConversationCreation: vi.fn(), createEmailConversation: vi.fn(), getEmailConversationComposer: vi.fn(),
  prepareEmailSend: vi.fn(), sendReviewedEmail: vi.fn(), getEmailSendStates: vi.fn(), retryEmailSend: vi.fn(),
  closeEmailSend: vi.fn(),
}));
vi.mock('@alga-psa/tickets/actions/ticketConversationActions', () => ({
  getTicketConversationAttention: vi.fn(), acknowledgeTicketConversationMessages: vi.fn(),
  setTicketConversationFollowing: vi.fn(), setTicketConversationStatus: vi.fn(),
  createTicketConversation: vi.fn(), getTicketConversation: vi.fn(),
  canReadTicketConversationAnchor: vi.fn(), getTicketConversationActivity: vi.fn(),
  getTicketConversationCreationAudiences: vi.fn(), listTicketConversations: vi.fn(),
}));
vi.mock('@alga-psa/tickets/actions/ticketConversationDraftActions', () => ({}));
vi.mock('@alga-psa/tickets/actions/ticketConversationComposerActions', () => ({}));
vi.mock('next/navigation', async (load) => ({
  ...(await load()) as typeof import('next/navigation'), useRouter: () => ({ push: vi.fn(), back: vi.fn() }),
}));
vi.mock('@alga-psa/ui/lib/i18n/client', async () => {
  const tickets = (await import('../../../../../../server/public/locales/en/features/tickets.json')).default;
  const common = (await import('../../../../../../server/public/locales/en/common.json')).default;
  const t = (key: string, options?: Record<string, unknown>) => {
    const [source, path] = key.startsWith('common:') ? [common, key.slice(7)] : [tickets, key];
    const found = path.split('.').reduce((data: any, part) => data?.[part], source as any) ?? options?.defaultValue;
    return typeof found === 'string'
      ? found.replace(/{{(\w+)}}/g, (match, name) => String(options?.[name] ?? match)) : key;
  };
  return {
    useTranslation: () => ({ t }),
    useFormatters: () => ({ formatDate: (date: string) => date, formatNumber: (value: number) => String(value) }),
  };
});

const email = vi.mocked(emailActions);
const tickets = vi.mocked(conversationActions);
const ok = <T,>(result: T) => ({ ok: true as const, result });
let sequence = 0;
/** Draft sessions and send states are kept per conversation, so every case gets its own. */
const nextId = () => `conversation-${++sequence}`;

beforeAll(() => {
  Object.defineProperty(Element.prototype, 'scrollIntoView', { configurable: true, value: () => {} });
});
beforeEach(() => {
  vi.resetAllMocks();
  email.getEmailSendStates.mockResolvedValue(ok([]));
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

const choose = async (combobox: string, option: string) => {
  fireEvent.keyDown(screen.getByRole('combobox', { name: combobox }), { key: 'ArrowDown' });
  fireEvent.click(await screen.findByRole('option', { name: option }));
};

describe('New conversation', () => {
  const create = vi.fn();
  const onCreated = vi.fn();
  const dialog = () => render(
    <NewTicketConversationDialog id="new" ticketId="ticket" createConversation={create} onClose={vi.fn()}
      onCreated={onCreated} audiences={[{ value: 'organization_private', label: 'Your organization' }]} />,
  );
  const name = (value: string) => fireEvent.change(screen.getByRole('textbox', { name: 'Name' }), { target: { value } });
  const submit = () => screen.getByRole('button', { name: 'Create' });
  beforeEach(() => { create.mockReset(); onCreated.mockReset(); });

  it('offers email with a mailbox and subject, and retries one request with one operation id', async () => {
    email.getEmailConversationCreation.mockResolvedValue(ok({ mailboxes: [
      { mailboxId: 'box-a', address: 'help@example.test', displayName: 'Help' },
      { mailboxId: 'box-b', address: 'parts@example.test', displayName: null },
    ] }));
    email.createEmailConversation.mockRejectedValueOnce(new Error('connection lost'))
      .mockResolvedValue(ok({ conversationId: 'made' } as Conversation));
    dialog();
    await screen.findByRole('combobox', { name: 'Type' });
    await choose('Type', 'Email');
    await choose('Send from mailbox', 'parts@example.test');
    name('Vendor');
    expect(submit()).toBeDisabled();
    fireEvent.change(screen.getByRole('textbox', { name: 'Subject' }), { target: { value: ' Broken part ' } });
    fireEvent.click(submit());
    await screen.findByText('Could not create the conversation. Try again.', { exact: false });
    fireEvent.click(submit());
    await waitFor(() => expect(onCreated).toHaveBeenCalledWith('made'));
    const [first, second] = email.createEmailConversation.mock.calls;
    expect(first).toEqual(['ticket', {
      name: 'Vendor', audience: 'organization_private', mailboxId: 'box-b', subject: 'Broken part',
      creationOperationId: expect.stringMatching(/^[a-f0-9-]{36}$/),
    }]);
    expect(second).toEqual(first);
    expect(create).not.toHaveBeenCalled();
  });

  it('states why when no mailbox can receive replies', async () => {
    email.getEmailConversationCreation.mockResolvedValue(ok({ mailboxes: [] }));
    dialog();
    await screen.findByRole('combobox', { name: 'Type' });
    await choose('Type', 'Email');
    expect(screen.getByRole('alert')).toHaveTextContent('No mailbox can receive replies');
    expect(submit()).toBeDisabled();
    expect(screen.queryByRole('textbox', { name: 'Subject' })).toBeNull();
  });

  it.each([
    ['cannot be created', () => Promise.resolve(ok(null))],
    ['cannot be checked', () => Promise.reject(new Error('offline'))],
  ])('creates an internal conversation as before when email %s', async (_label, read) => {
    email.getEmailConversationCreation.mockImplementation(read);
    create.mockResolvedValue({ ok: true, conversation: { conversationId: 'internal' } });
    dialog();
    await waitFor(() => expect(email.getEmailConversationCreation).toHaveBeenCalled());
    await act(async () => {});
    expect(screen.queryByRole('combobox', { name: 'Type' })).toBeNull();
    name('Notes');
    fireEvent.click(submit());
    await waitFor(() => expect(onCreated).toHaveBeenCalledWith('internal'));
    expect(email.createEmailConversation).not.toHaveBeenCalled();
  });
});

function draftStore(payload: ConversationDraftPayload | null = null) {
  const store = { revision: payload ? 1 : 0, payload };
  return {
    store,
    api: {
      getTicketConversationDraft: vi.fn(async () => ok({ ...store, contentFormat: 'plain-text' as const })),
      saveTicketConversationDraft: vi.fn(async (_t: string, _c: string, input: { payload: ConversationDraftPayload }) => {
        store.payload = input.payload;
        return ok(++store.revision);
      }),
      discardTicketConversationDraft: vi.fn(async () => { store.payload = null; return ok(++store.revision); }),
      publishTicketConversationDraft: vi.fn(),
      uploadTicketConversationFile: vi.fn(),
      describeTicketConversationFiles: vi.fn(async () => []),
    },
  };
}

const context = (over: Partial<Parameters<typeof ok>[0]> = {}) => ok({
  from: { email: 'help@example.test', name: 'Help' }, subject: 'Broken part',
  defaults: { to: ['vendor@example.test'], cc: ['new.colleague@example.test'] },
  knownAddresses: ['vendor@example.test'], ...(over as object),
});

const recipients = (to: string[], cc: string[] = []) => ({ emailRecipients: { to, cc } });
const draft = (content: string, extensionFields: ConversationDraftPayload['extensionFields'] = {}): ConversationDraftPayload =>
  ({ content, parentCommentId: null, selectedFileIds: [], extensionFields });

async function composer(payload: ConversationDraftPayload | null = null) {
  const drafts = draftStore(payload);
  const conversationId = nextId();
  const onMessagesChanged = vi.fn();
  const element = (messages: { comment_id: string }[] = []) => (
    <EmailConversationComposer id="c" ticketId="ticket" conversationId={conversationId}
      api={drafts.api as unknown as ConversationComposerProps['api']}
      messages={messages as ConversationComposerProps['messages']} maxFileBytes={1000} audienceLabel="Your organization"
      onDraftChanged={vi.fn()} onMessagesChanged={onMessagesChanged} />
  );
  const view = render(element());
  const body = await screen.findByRole('textbox', { name: 'Message' });
  await screen.findByText('From help@example.test · Subject: Broken part');
  return {
    ...drafts, conversationId, onMessagesChanged, body,
    type: (value: string) => fireEvent.change(body, { target: { value } }),
    receive: (commentId: string) => view.rerender(element([{ comment_id: commentId }])),
  };
}
const chips = (field: 'to' | 'cc') =>
  [...document.querySelectorAll(`[id^="c-${field}-chip-"]`)].map((chip) => chip.getAttribute('title'));
const reviewButton = () => screen.getByRole('button', { name: 'Review' });
const review = {
  operationId: 'operation-1', envelopeHash: 'h'.repeat(64), revision: 1,
  envelope: {
    version: 1 as const, mailboxId: 'box', transport: 'smtp', microsoftProviderId: null,
    from: { email: 'server-from@example.test', name: 'Server' }, to: ['server-to@example.test'],
    cc: ['server-cc@example.test'], subject: 'Server subject', bodyText: 'Server body\nsecond line', parentCommentId: null,
    files: [{ fileId: 'f', fileName: 'quote.pdf', mimeType: 'application/pdf', size: 2048, contentHash: 'x' }],
  },
};

describe('email composer', () => {
  beforeEach(() => { email.getEmailConversationComposer.mockResolvedValue(context()); });

  it('suggests reply-all and marks a new address in words', async () => {
    await composer();
    expect(chips('to')).toEqual(['vendor@example.test']);
    expect(chips('cc')).toEqual(['new.colleague@example.test']);
    expect(document.getElementById('c-cc-chip-new.colleague@example.test')).toHaveTextContent('New');
    expect(document.getElementById('c-to-chip-vendor@example.test')).not.toHaveTextContent('New');
    expect(screen.getByText(/have not been on a sent email/)).toBeVisible();
  });

  it('marks nothing before the first sent email', async () => {
    email.getEmailConversationComposer.mockResolvedValue(context({ knownAddresses: null }));
    await composer();
    expect(document.getElementById('c-cc-chip-new.colleague@example.test')).not.toHaveTextContent('New');
    expect(screen.queryByText(/have not been on a sent email/)).toBeNull();
  });

  it('keeps the recipients of a saved draft', async () => {
    const view = await composer(draft('Already writing', recipients(['mine@example.test'])));
    expect(chips('to')).toEqual(['mine@example.test']);
    expect(chips('cc')).toEqual([]);
    expect(view.body).toHaveValue('Already writing');
  });

  it('keeps the recipients on screen when a reply arrives while the person writes', async () => {
    const view = await composer();
    view.type('Hello');
    email.getEmailConversationComposer.mockResolvedValue(context({ defaults: { to: ['later@example.test'], cc: [] } }));
    view.receive('reply-1');
    await waitFor(() => expect(email.getEmailConversationComposer).toHaveBeenCalledTimes(2));
    await act(async () => {});
    expect(chips('to')).toEqual(['vendor@example.test']);
    expect(chips('cc')).toEqual(['new.colleague@example.test']);
  });

  it('autosaves plain text while recipients are missing or half typed', async () => {
    email.getEmailConversationComposer.mockResolvedValue(context({ defaults: null, knownAddresses: null }));
    const view = await composer();
    view.type('[{"looks":"like blocks"}]');
    const to = screen.getByRole('textbox', { name: 'To' });
    fireEvent.change(to, { target: { value: 'half@' } });
    fireEvent.blur(to);
    await waitFor(() => expect(view.store.payload?.content).toBe('[{"looks":"like blocks"}]'), { timeout: 3000 });
    expect(view.store.payload?.extensionFields).toEqual(recipients([]));
    expect(reviewButton()).toBeDisabled();
  });

  it('reviews exactly the server envelope and sends once', async () => {
    const view = await composer();
    view.type('Local body');
    email.prepareEmailSend.mockResolvedValue(ok(review));
    email.sendReviewedEmail.mockResolvedValue(ok({ status: 'confirmed' } as never));
    fireEvent.click(reviewButton());
    const dialog = await screen.findByRole('dialog');
    expect(email.prepareEmailSend).toHaveBeenCalledWith(view.conversationId, view.store.revision);
    for (const text of ['Server <server-from@example.test>', 'server-to@example.test', 'server-cc@example.test',
      'Server subject', 'quote.pdf (2 KB)', /reply-tracking line is added/]) {
      expect(within(dialog).getByText(text, { exact: false })).toBeVisible();
    }
    expect(document.getElementById('c-envelope-body')!.textContent).toBe('Server body\nsecond line');
    expect(within(dialog).queryByText('Local body')).toBeNull();

    const send = within(dialog).getByRole('button', { name: 'Send' });
    fireEvent.click(send);
    fireEvent.click(send);
    await screen.findByText('Your email was accepted for sending.');
    expect(email.sendReviewedEmail).toHaveBeenCalledOnce();
    expect(email.sendReviewedEmail).toHaveBeenCalledWith(
      { operationId: 'operation-1', envelopeHash: review.envelopeHash, revision: 1 });
    expect(view.body).toHaveValue('');
    expect(view.onMessagesChanged).toHaveBeenCalled();
  });

  it('keeps the draft and asks for a new review when the server says so', async () => {
    const view = await composer();
    view.type('Keep me');
    email.prepareEmailSend.mockResolvedValue(ok(review));
    email.sendReviewedEmail.mockResolvedValue(ok({ status: 'new_review_required' } as never));
    fireEvent.click(reviewButton());
    fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Send' }));
    await screen.findByText(/nothing was sent/);
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(view.body).toHaveValue('Keep me');
    expect(view.api.discardTicketConversationDraft).not.toHaveBeenCalled();
  });

  it('confirms the same review again after a lost response', async () => {
    const view = await composer();
    view.type('Once');
    email.prepareEmailSend.mockResolvedValue(ok(review));
    email.sendReviewedEmail.mockRejectedValueOnce(new Error('lost')).mockResolvedValue(ok({ status: 'confirmed' } as never));
    fireEvent.click(reviewButton());
    const send = within(await screen.findByRole('dialog')).getByRole('button', { name: 'Send' });
    fireEvent.click(send);
    await screen.findByText(/it will not be sent twice/);
    fireEvent.click(send);
    await screen.findByText('Your email was accepted for sending.');
    expect(email.sendReviewedEmail.mock.calls[1]).toEqual(email.sendReviewedEmail.mock.calls[0]);
    expect(email.prepareEmailSend).toHaveBeenCalledOnce();
  });

  it('re-reads the conversation when a review with an unknown answer is dismissed', async () => {
    const view = await composer();
    view.type('Maybe sent');
    email.prepareEmailSend.mockResolvedValue(ok(review));
    // The server accepted it, consuming the draft, and the answer never arrived.
    email.sendReviewedEmail.mockImplementation(async () => {
      view.store.payload = null;
      view.store.revision += 1;
      throw new Error('lost');
    });
    fireEvent.click(reviewButton());
    const dialog = await screen.findByRole('dialog');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Send' }));
    await screen.findByText(/it will not be sent twice/);
    expect(view.onMessagesChanged).not.toHaveBeenCalled();
    const reads = email.getEmailSendStates.mock.calls.length;
    email.getEmailConversationComposer.mockResolvedValue(context({ defaults: { to: ['later@example.test'], cc: [] } }));

    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(view.onMessagesChanged).toHaveBeenCalled());
    expect(email.getEmailSendStates.mock.calls.length).toBeGreaterThan(reads);
    expect(await screen.findByRole('textbox', { name: 'Message' })).toHaveValue('');
    // Nothing is pinned to the consumed draft: the next message takes the current suggestion.
    view.receive('the-sent-message');
    await waitFor(() => expect(chips('to')).toEqual(['later@example.test']));
  });

  it('shows the refusal in words', async () => {
    const view = await composer();
    view.type('Body');
    email.prepareEmailSend.mockResolvedValue({ ok: false, code: 'EMAIL_MAILBOX_CANNOT_SEND' });
    fireEvent.click(reviewButton());
    expect(await screen.findByText('The selected mailbox cannot send email.')).toBeVisible();
  });
});

describe('send state on a message', () => {
  const state = (over: object) => ({
    commentId: 'comment', operationId: 'attempt-1', status: 'sent' as const, failureCode: null, held: false, closed: false,
    canRetry: false, canClose: false, duplicateRisk: false, ...over,
  });
  const status = async (over: object, readOnly?: boolean) => {
    email.getEmailSendStates.mockResolvedValue(ok([state(over)]));
    render(<EmailMessageStatus id="s" ticketId="ticket" conversationId={nextId()} commentId="comment" readOnly={readOnly} />);
    return screen.findByRole('status');
  };

  it.each([
    [{ status: 'queued' }, 'Waiting to send'],
    [{ status: 'queued', held: true }, 'An earlier email in this conversation has an unknown outcome'],
    [{ status: 'sending' }, 'Sending…'],
    [{ status: 'sent' }, 'Email sent'],
    [{ status: 'failed', failureCode: 'transport_rejected' }, 'Email not sent. The mail service refused it.'],
    [{ status: 'unknown' }, 'The email may have been delivered.'],
    [{ status: 'unknown', closed: true }, 'Marked as not to be sent again.'],
  ])('says %o in words', async (over, words) => {
    expect(await status(over)).toHaveTextContent(words);
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('warns about a duplicate before retrying an unknown send', async () => {
    email.retryEmailSend.mockResolvedValue(ok({ operationId: 'attempt-2' }));
    await status({ status: 'unknown', duplicateRisk: true, canRetry: true, canClose: true, envelope: review.envelope });
    expect(email.retryEmailSend).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Send again' }));
    const dialog = screen.getByRole('dialog');
    expect(within(dialog).getByText(/may get this email twice/)).toBeVisible();
    expect(within(dialog).getByText('Server subject')).toBeVisible();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Send again' }));
    await waitFor(() => expect(email.retryEmailSend).toHaveBeenCalledWith('attempt-1', true));
  });

  it('keeps warning when the latest attempt failed but an earlier one may have been delivered', async () => {
    email.retryEmailSend.mockResolvedValue(ok({ operationId: 'attempt-3' }));
    const shown = await status({
      status: 'failed', failureCode: 'transport_rejected', duplicateRisk: true, canRetry: true, envelope: review.envelope,
    });
    expect(shown).toHaveTextContent(
      'The latest attempt failed. An earlier attempt may have been delivered. The mail service refused it.');
    fireEvent.click(screen.getByRole('button', { name: 'Send again' }));
    const dialog = screen.getByRole('dialog');
    expect(within(dialog).getByText(/may get this email twice/)).toBeVisible();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Send again' }));
    await waitFor(() => expect(email.retryEmailSend).toHaveBeenCalledWith('attempt-1', true));
  });

  it('retries a failed send without the duplicate warning', async () => {
    email.retryEmailSend.mockResolvedValue(ok({ operationId: 'attempt-2' }));
    await status({ status: 'failed', canRetry: true, envelope: review.envelope });
    fireEvent.click(screen.getByRole('button', { name: 'Send again' }));
    const dialog = screen.getByRole('dialog');
    expect(within(dialog).queryByText(/twice/)).toBeNull();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Send again' }));
    await waitFor(() => expect(email.retryEmailSend).toHaveBeenCalledWith('attempt-1', false));
  });

  it('closes an unknown send without sending', async () => {
    email.closeEmailSend.mockResolvedValue(ok(null as never));
    await status({ status: 'unknown', canRetry: true, canClose: true, envelope: review.envelope });
    fireEvent.click(screen.getByRole('button', { name: "Don't send again" }));
    const dialog = screen.getByRole('dialog', { name: 'Don’t send this email again?' });
    fireEvent.click(within(dialog).getByRole('button', { name: "Don't send again" }));
    await waitFor(() => expect(email.closeEmailSend).toHaveBeenCalledWith('attempt-1'));
    expect(email.retryEmailSend).not.toHaveBeenCalled();
  });

  it('offers no decision on a read-only screen', async () => {
    await status({ status: 'unknown', canRetry: true, canClose: true }, true);
    expect(screen.queryByRole('button')).toBeNull();
  });

  const advance = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
  const message = (conversationId: string, commentId = 'comment') => (
    <EmailMessageStatus key={commentId} id={commentId} ticketId="ticket" conversationId={conversationId}
      commentId={commentId} />
  );

  it.each([
    ['is lost', () => Promise.reject(new Error('offline')),
      { status: 'failed', canRetry: true }, 'Email not sent', ['Send again']],
    ['is refused', () => Promise.resolve({ ok: false as const, code: 'EMAIL_UNAVAILABLE' }),
      { status: 'unknown', canRetry: true, canClose: true }, 'may have been delivered',
      ['Send again', "Don't send again"]],
  ])('reads again when the first read %s', async (_label, first, over, words, buttons) => {
    vi.useFakeTimers();
    email.getEmailSendStates.mockImplementationOnce(first).mockResolvedValue(ok([state(over)]));
    render(message(nextId()));
    await advance(0);
    expect(screen.queryByRole('status')).toBeNull();
    await advance(1_500);
    expect(screen.getByRole('status')).toHaveTextContent(words);
    expect(screen.getAllByRole('button').map((button) => button.textContent)).toEqual(buttons);
    // Nothing is on its way, so reading stops, and no decision was taken for the person.
    await advance(60_000);
    expect(email.getEmailSendStates).toHaveBeenCalledTimes(2);
    expect(email.retryEmailSend).not.toHaveBeenCalled();
    expect(email.closeEmailSend).not.toHaveBeenCalled();
  });

  it('stops reading a failed conversation once it is no longer shown', async () => {
    vi.useFakeTimers();
    email.getEmailSendStates.mockRejectedValue(new Error('offline'));
    const view = render(message(nextId()));
    await advance(1_500);
    expect(email.getEmailSendStates).toHaveBeenCalledTimes(2);
    view.unmount();
    await advance(60_000);
    expect(email.getEmailSendStates).toHaveBeenCalledTimes(2);
  });

  it('starts no read when one fails after the screen has gone', async () => {
    vi.useFakeTimers();
    let fail!: (reason: Error) => void;
    email.getEmailSendStates.mockReturnValue(new Promise((_resolve, reject) => { fail = reject; }));
    const view = render(message(nextId()));
    await advance(0);
    view.unmount();
    await advance(0);
    fail(new Error('offline'));
    await advance(60_000);
    expect(email.getEmailSendStates).toHaveBeenCalledOnce();
  });

  it('reads again when the read for a new message fails', async () => {
    vi.useFakeTimers();
    const conversationId = nextId();
    const added = state({ commentId: 'added', status: 'failed' });
    email.getEmailSendStates.mockResolvedValueOnce(ok([state({})])).mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValue(ok([state({}), added]));
    const view = render(<>{message(conversationId)}</>);
    await advance(0);
    view.rerender(<>{message(conversationId)}{message(conversationId, 'added')}</>);
    await advance(0);
    expect(screen.getAllByRole('status')).toHaveLength(1);
    await advance(1_500);
    expect(screen.getAllByRole('status')[1]).toHaveTextContent('Email not sent');
    expect(email.getEmailSendStates).toHaveBeenCalledTimes(3);
  });

  it('polls a moving email from the first delay after failed reads', async () => {
    vi.useFakeTimers();
    email.getEmailSendStates.mockRejectedValueOnce(new Error('offline')).mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValue(ok([state({ status: 'sending' })]));
    render(message(nextId()));
    await advance(1_500 + 3_000);
    expect(email.getEmailSendStates).toHaveBeenCalledTimes(3);
    await advance(1_500);
    expect(email.getEmailSendStates).toHaveBeenCalledTimes(4);
  });
});

describe('in the ticket screen', () => {
  const emailRow: Conversation = {
    conversationId: 'email-row', name: 'Vendor', audience: 'shared_it', ownerId: 'ticket', ownerType: 'ticket', tenant: 'tenant',
    kind: 'email', kindRegistered: true, status: 'open', revision: 1, attentionVersion: 0, createdBy: 'other',
    createdAt: '2026-12-24T12:00:00.000Z', updatedAt: '2026-12-24T12:00:00.000Z', canPost: false,
  };
  const screenFor = (on: boolean) => render(
    <FeatureFlagBootstrapProvider initialFeatureFlags={{
      'capability:ticket-conversations': on, 'capability:ticket-conversations:admit': on,
    }}>
      <TicketConversationNavigator id="nav" ticketId="ticket">
        <textarea aria-label="Native ticket composer" />
      </TicketConversationNavigator>
    </FeatureFlagBootstrapProvider>,
  );

  it('lets a seat technician read an email conversation with no way to send', async () => {
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({ width: 720 } as DOMRect);
    tickets.listTicketConversations.mockResolvedValue([emailRow]);
    tickets.getTicketConversation.mockResolvedValue({ conversation: emailRow, messages: [{
      comment_id: 'comment', thread_id: 'thread', parent_comment_id: null, user_id: 'other', note: 'Sent to the vendor',
      markdown_content: null, created_at: emailRow.createdAt,
    }] } as never);
    tickets.getTicketConversationAttention.mockResolvedValue([] as never);
    tickets.getTicketConversationCreationAudiences.mockResolvedValue([]);
    tickets.getTicketConversationActivity.mockResolvedValue({ entries: [] } as never);
    email.getEmailSendStates.mockResolvedValue(ok([{
      commentId: 'comment', operationId: 'a', status: 'failed', failureCode: null, held: false, closed: false,
      canRetry: false, canClose: false,
    }]));
    screenFor(true);
    fireEvent.click(await screen.findByRole('button', { name: /Vendor/ }));
    expect(await screen.findByText('Email not sent')).toBeVisible();
    expect(screen.getByText('Sent to the vendor')).toBeVisible();
    for (const name of ['Review', 'Send', 'Send again', "Don't send again", 'Attach files', 'Mark done']) {
      expect(screen.queryByRole('button', { name })).toBeNull();
    }
    expect(screen.queryByRole('textbox', { name: 'Message' })).toBeNull();
    expect(email.getEmailConversationComposer).not.toHaveBeenCalled();
  });

  it('adds nothing and requests nothing with the flag off and no stored conversations', async () => {
    tickets.listTicketConversations.mockResolvedValue([]);
    screenFor(false);
    await act(async () => {});
    expect(screen.getByRole('textbox', { name: 'Native ticket composer' })).toBeVisible();
    expect(screen.queryByRole('navigation')).toBeNull();
    for (const action of Object.values(email)) expect(action).not.toHaveBeenCalled();
    for (const action of Object.values(tickets)) expect(action).not.toHaveBeenCalled();
  });
});
