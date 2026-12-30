// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { Suspense } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { ConversationComposerProps } from '@alga-psa/tickets/components/ticket/conversation/composerTypes';
import { InternalConversationComposer } from '@alga-psa/tickets/components/ticket/conversation/InternalConversationComposer';
import { getAskAiComposerSources, submitAskAiComposerQuestion } from '../../lib/conversationAi/actions';

vi.mock('@enterprise/components/tickets/conversationComposerModes', () => import('./conversationComposerModes'));
vi.mock('../../lib/conversationAi/actions', () => ({
  getAskAiComposerSources: vi.fn(),
  submitAskAiComposerQuestion: vi.fn(),
}));
vi.mock('@alga-psa/ui/lib/i18n/client', () => ({
  useTranslation: () => ({ t: (key: string, params?: { audience?: string }) => params?.audience ?? key.split('.').at(-1) }),
}));
vi.mock('@alga-psa/ui/editor', () => ({
  TextEditor: ({ initialContent }: { initialContent: string }) => (
    <textarea aria-label="Ordinary message" defaultValue={initialContent} />
  ),
}));

const sources = vi.mocked(getAskAiComposerSources);
const submit = vi.mocked(submitAskAiComposerQuestion);
const admitted = [
  { conversationId: 'triage', name: 'Triage' },
  { conversationId: 'investigation', name: 'Investigation' },
];
const content = '[{"type":"paragraph","content":[{"type":"text","text":"Ordinary draft"}]}]';
const api = {
  getTicketConversationDraft: vi.fn(async () => ({
    ok: true, result: { revision: 3, payload: {
      content, parentCommentId: 'parent', selectedFileIds: ['file'], extensionFields: {},
    } },
  })),
  describeTicketConversationFiles: vi.fn(async () => [{ fileId: 'file', fileName: 'notes.txt', size: 12 }]),
  publishTicketConversationDraft: vi.fn(async () => ({ ok: true, result: { commentId: 'posted', threadId: 'thread' } })),
};
const refresh = vi.fn();
let conversationId = 0;
const result = {
  status: 'succeeded' as const,
  question: { commentId: 'question', threadId: 'exchange' },
  answer: { commentId: 'answer', threadId: 'exchange' },
};

function composer(destination: string, internal = true) {
  return (
    <Suspense fallback={null}>
      <InternalConversationComposer key={destination} id="composer" ticketId="ticket" conversationId={destination}
        audienceLabel={internal ? 'Your organization' : undefined} messages={[]} api={api as unknown as ConversationComposerProps['api']}
        maxFileBytes={100} onDraftChanged={() => {}} onMessagesChanged={refresh} />
    </Suspense>
  );
}

async function openMode() {
  render(composer(String(++conversationId)));
  fireEvent.click(await screen.findByRole('button', { name: 'mode' }));
  return screen.getByRole('form', { name: 'mode' });
}

beforeEach(() => {
  vi.clearAllMocks();
  sources.mockResolvedValue(admitted);
  submit.mockResolvedValue(result);
});
afterEach(cleanup);

it('shows only admitted sources, sends the narrowed selection once, and preserves the ordinary draft', async () => {
  let finish!: (answer: typeof result) => void;
  submit.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  const form = await openMode();
  expect(screen.getByText('Your organization')).toBeTruthy();
  const first = screen.getByRole<HTMLInputElement>('checkbox', { name: 'Triage' });
  const second = screen.getByRole<HTMLInputElement>('checkbox', { name: 'Investigation' });
  expect(first.checked && second.checked).toBe(true);
  expect(screen.queryByRole('checkbox', { name: 'Private notes' })).toBeNull();

  fireEvent.change(screen.getByRole('textbox', { name: 'question' }), { target: { value: 'What changed?' } });
  fireEvent.click(first);
  fireEvent.click(second);
  fireEvent.submit(form);
  expect(submit).not.toHaveBeenCalled();
  fireEvent.click(second);
  fireEvent.submit(form);
  fireEvent.submit(form);
  expect(submit).toHaveBeenCalledExactlyOnceWith('ticket', String(conversationId), {
    operationId: expect.any(String), question: 'What changed?', sourceConversationIds: ['investigation'],
  });
  await act(async () => { finish(result); });
  expect(refresh).toHaveBeenCalledTimes(1);
  expect(api.publishTicketConversationDraft).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: 'back' }));
  expect(screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'Ordinary message' }).value).toBe(content);
  expect(screen.getByText(/notes.txt/)).toBeTruthy();
  expect(screen.getByText('replyTargetMissing')).toBeTruthy();
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'post' })); });
  expect(api.publishTicketConversationDraft).toHaveBeenCalledExactlyOnceWith(
    'ticket', String(conversationId), { revision: 3, operationId: expect.any(String) },
  );
});

it('reuses the request for running and unconfirmed attempts, then allows a new attempt after discard', async () => {
  submit.mockRejectedValueOnce(new Error('Lost response')).mockResolvedValueOnce({ status: 'running' })
    .mockResolvedValueOnce({ status: 'discarded' }).mockResolvedValueOnce({ status: 'failed' });
  const form = await openMode();
  fireEvent.submit(form);
  expect(submit).not.toHaveBeenCalled();
  fireEvent.change(screen.getByRole('textbox', { name: 'question' }), { target: { value: 'What changed?' } });
  for (const status of ['unconfirmed', 'running', 'discarded', 'failed']) {
    fireEvent.submit(form);
    expect(await screen.findByText(status)).toBeTruthy();
  }
  const attempts = submit.mock.calls.map(([, , request]) => request);
  expect(attempts.slice(0, 3)).toEqual([attempts[0], attempts[0], attempts[0]]);
  expect(attempts[3].operationId).not.toBe(attempts[0].operationId);
  expect(refresh).not.toHaveBeenCalled();
});

it('ignores a response from a conversation the technician left and hides controls when unavailable', async () => {
  let finish!: (answer: typeof result) => void;
  submit.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  const first = String(++conversationId);
  const view = render(composer(first));
  fireEvent.click(await screen.findByRole('button', { name: 'mode' }));
  fireEvent.change(screen.getByRole('textbox', { name: 'question' }), { target: { value: 'What changed?' } });
  fireEvent.submit(screen.getByRole('form'));
  sources.mockResolvedValueOnce(null);
  view.rerender(composer(String(++conversationId)));
  await screen.findByRole('textbox', { name: 'Ordinary message' });
  await act(async () => { finish(result); });
  expect(screen.queryByRole('button', { name: 'mode' })).toBeNull();
  expect(refresh).not.toHaveBeenCalled();
  view.rerender(composer(String(++conversationId), false));
  await screen.findByRole('textbox', { name: 'Ordinary message' });
  expect(sources).toHaveBeenCalledTimes(2);
});

it('keeps the mode hidden while resolving sources and drops a late list from another destination', async () => {
  let resolveSources!: (options: typeof admitted) => void;
  sources.mockImplementationOnce(() => new Promise(resolve => { resolveSources = resolve; }));
  sources.mockResolvedValueOnce(null);
  const view = render(composer(String(++conversationId)));
  await screen.findByRole('textbox', { name: 'Ordinary message' });
  // The mode is lazy-loaded. Wait until the source request starts before navigating.
  await vi.waitFor(() => expect(sources).toHaveBeenCalledTimes(1));
  expect(screen.queryByRole('button', { name: 'mode' })).toBeNull();

  view.rerender(composer(String(++conversationId)));
  await vi.waitFor(() => expect(sources).toHaveBeenCalledTimes(2));
  await act(async () => { resolveSources(admitted); });
  expect(screen.queryByRole('button', { name: 'mode' })).toBeNull();
  expect(screen.queryByText('Triage')).toBeNull();
});
