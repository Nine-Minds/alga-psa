// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { Suspense, useContext, useState, type ComponentType, type ReactNode } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { Conversation, ConversationDraft } from '@alga-psa/conversations';
import { TicketConversationNavigator } from '@alga-psa/tickets/components/ticket/TicketConversationNavigator';
import { TicketConversationViewContext } from '@alga-psa/tickets/components/ticket/TicketConversationViewContext';
import { usePreparedDraftPrefill } from '@alga-psa/tickets/components/ticket/conversation/usePreparedDraftPrefill';
import { TicketDataSourceProvider } from '@alga-psa/tickets/components/ticket/TicketDataSourceContext';
import { FeatureFlagBootstrapProvider } from '@alga-psa/ui/capability/bootstrapContext';
import { KeyboardShortcutsProvider } from '@alga-psa/ui/keyboard-shortcuts';
import TicketConversation from '@alga-psa/tickets/components/ticket/TicketConversation';
import { BentoTimelineTile } from '@alga-psa/tickets/components/ticket/bento/BentoTimelineTile';
import { canSynthesizeTicketConversation, submitTicketConversationSynthesis } from '../../lib/conversationAi/actions';
import { createTicketRichTextParagraph } from '@alga-psa/tickets/lib/ticketRichText';
import type { TicketNamedConversationMethods } from '@alga-psa/tickets/lib/ticketDataSource';
import { nativeTicketDataSource } from '@alga-psa/tickets/lib/nativeTicketDataSource';

vi.mock('@enterprise/components/tickets/conversationToolbar', () => import('./conversationToolbar'));
vi.mock('../../lib/conversationAi/actions', () => ({
  canSynthesizeTicketConversation: vi.fn(),
  submitTicketConversationSynthesis: vi.fn(),
}));
vi.mock('next/navigation', () => ({ useSearchParams: () => new URLSearchParams(), useRouter: () => ({}) }));
vi.mock('next/dynamic', async () => {
  const { lazy } = await import('react');
  return { default: (load: () => Promise<ComponentType>) => lazy(async () => ({ default: await load() })) };
});
vi.mock('@alga-psa/tickets/components/ticket/TicketNotificationSuppressionControl', () => ({ default: () => null }));
vi.mock('@alga-psa/tickets/components/cannedResponses/useCannedResponseSnippets', () => ({
  useCannedResponseSnippets: () => undefined,
}));
vi.mock('@alga-psa/core/context/DocumentsCrossFeatureContext', () => ({
  useDocumentsCrossFeature: () => ({ deleteDocument: vi.fn() }),
}));
vi.mock('@alga-psa/ui/components', async () => ({
  ...await import('@alga-psa/ui/components/CommentThreadList'),
  ...await import('@alga-psa/ui/components/HybridThreadNode'),
}));
vi.mock('@alga-psa/ui/lib/i18n/client', async () => {
  const { default: tickets } = await import('../../../../../server/public/locales/en/features/tickets.json');
  const { default: common } = await import('../../../../../server/public/locales/en/common.json');
  return {
    useTranslation: (ns: string | string[]) => ({
      t: (key: string, options?: Record<string, string> | string) => {
        const commonKey = key.startsWith('common:');
        const label = key.replace(/^common:/, '').split('.').reduce<unknown>(
          (data, part) => (data as Record<string, unknown>)?.[part], commonKey || ns === 'common' ? common : tickets,
        );
        return typeof label === 'string' ? label.replace(/{{(\w+)}}/g, (_, field) =>
          typeof options === 'object' ? options[field] ?? '' : '') : typeof options === 'string' ? options : key;
      },
      i18n: { language: 'en' },
    }),
    useFormatters: () => ({ formatDate: String, formatNumber: String, formatCurrency: String }),
  };
});
vi.mock('@alga-psa/ui/components/CustomSelect', () => ({
  default: ({ id, label, value, options, disabled, onValueChange }: {
    id: string; label: string; value: string; disabled?: boolean;
    options: { value: string; label: string }[]; onValueChange: (value: string) => void;
  }) => (
    <select id={id} aria-label={label} value={value} disabled={disabled}
      onChange={(event) => onValueChange(event.target.value)}>
      <option value="" />
      {options.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
    </select>
  ),
}));
vi.mock('@alga-psa/ui/editor', () => ({
  TextEditor: ({ initialContent, onContentChange }: {
    initialContent?: string | { content?: { text?: string }[] }[]; onContentChange: (blocks: unknown[]) => void;
  }) => {
    const blocks = typeof initialContent === 'string' ? JSON.parse(initialContent) : initialContent;
    return <textarea aria-label="Named draft" defaultValue={blocks?.[0]?.content?.[0]?.text ?? ''}
      onChange={(event) => onContentChange(createTicketRichTextParagraph(event.target.value))} />;
  },
  RichTextViewer: ({ content }: { content: { content: { text: string }[] }[] }) => <p>{content[0]?.content[0]?.text}</p>,
}));

const available = vi.mocked(canSynthesizeTicketConversation);
const synthesize = vi.mocked(submitTicketConversationSynthesis);
const stored = new Map<string | null, ConversationDraft>();
const first = 'triage';
const second = 'investigation';
let ticketId: string;
let nextTicket = 0;

function conversation(conversationId: string, name: string, canPost = true): Conversation {
  return {
    conversationId, name, canPost, tenant: 'tenant', ownerType: 'ticket', ownerId: ticketId,
    kind: 'internal', kindRegistered: true, audience: 'organization_private',
    status: 'open', revision: 1, attentionVersion: 0, createdBy: 'author',
    createdAt: '2026-12-24T12:00:00Z', updatedAt: '2026-12-24T12:00:00Z',
  };
}

const api = {
  listTicketConversations: vi.fn(async () => [
    conversation(first, 'Triage'), conversation(second, 'Investigation'), conversation('view-only', 'View only', false),
  ]),
  getTicketConversation: vi.fn(async (_ticketId: string, conversationId: string) => ({
    conversation: conversation(conversationId, conversationId === first ? 'Triage' : 'Investigation'),
    messages: [], composer: 'internal',
  })),
  getTicketConversationCreationAudiences: vi.fn(async () => []),
  getTicketConversationAttention: vi.fn(async () => []),
  getTicketConversationDraft: vi.fn(async (ownerId: string, conversationId: string | null) => ({
    ok: true, result: (ownerId === ticketId ? stored.get(conversationId) : undefined) ?? { revision: 0, payload: null },
  })),
  saveTicketConversationDraft: vi.fn<TicketNamedConversationMethods['saveTicketConversationDraft']>(
    async () => ({ ok: false, code: 'CONVERSATION_DRAFT_CONFLICT' }),
  ),
  publishTicketConversationDraft: vi.fn(),
  sharing: { consumePreparedTicketConversationDraft: vi.fn() },
};

function savePrepared(destination: string | null, revision: number, content: string) {
  stored.set(destination, {
    revision, contentFormat: 'plain-text',
    payload: { content, selectedFileIds: [], parentCommentId: null, extensionFields: {} },
  });
}

const admitted = { 'capability:ticket-conversations': true, 'capability:ticket-conversations:admit': true };
const dataSource = {
  ...nativeTicketDataSource,
  namedConversations: api as unknown as TicketNamedConversationMethods,
  activity: { ...nativeTicketDataSource.activity, getTicketTimelineEntries: async () => [] },
  viewer: { ...nativeTicketDataSource.viewer, getUserContactId: async () => null },
};

function NativeEditor() {
  const { prefill } = useContext(TicketConversationViewContext);
  const [text, setText] = useState('Original native reply');
  const { control } = usePreparedDraftPrefill({
    id: 'native', prefill, editorKey: 0, hasContent: Boolean(text), scheduling: false,
    apply: (blocks) => {
      const content = blocks[0]?.content as { text: string }[];
      setText(content[0].text);
    },
  });
  return <><textarea aria-label="Native draft" value={text} onChange={(event) => setText(event.target.value)} />{control}</>;
}

function view({ id = ticketId, enable = true, readOnly = false, drawer = true, children = <NativeEditor /> }: {
  id?: string; enable?: boolean; readOnly?: boolean; drawer?: boolean; children?: ReactNode;
} = {}) {
  return (
    <FeatureFlagBootstrapProvider initialFeatureFlags={{ ...admitted, 'capability:ticket-conversations:admit': enable }}>
      <TicketDataSourceProvider dataSource={dataSource}>
        <TicketConversationNavigator id="navigator" ticketId={id} isInDrawer={drawer} readOnly={readOnly}>
          {children}
        </TicketConversationNavigator>
      </TicketDataSourceProvider>
    </FeatureFlagBootstrapProvider>
  );
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

const button = (name: string) => screen.getByRole<HTMLButtonElement>('button', { name });
const namedEditor = () => screen.findByRole<HTMLTextAreaElement>('textbox', { name: 'Named draft' });
const select = (id: string, value: string) => fireEvent.change(document.getElementById(id)!, { target: { value } });
const destination = (value: string) => select('navigator-synthesize-dialog-destination', value);
const navigate = (value: string) => select('navigator-select', value);
const succeeded = (draftRevision: number) => ({ status: 'succeeded' as const, runId: 'run', draftRevision });
const dismissProgress = () => fireEvent.click(document.getElementById('navigator-synthesize-dialog-close-progress')!);

async function open() {
  fireEvent.click(await screen.findByRole('button', { name: 'Synthesize' }));
}

beforeEach(() => {
  ticketId = `ticket-${++nextTicket}`;
  window.history.replaceState(null, '', '/msp/tickets/current');
  vi.clearAllMocks();
  stored.clear();
  available.mockResolvedValue(true);
  synthesize.mockReset();
});

afterEach(cleanup);

it('requires a destination, shows progress, and opens the saved editable named draft without a second write', async () => {
  const pending = deferred<ReturnType<typeof succeeded>>();
  synthesize.mockReturnValueOnce(pending.promise);
  render(view({ drawer: false }));
  await open();
  expect(button('Generate draft').disabled).toBe(false);
  fireEvent.click(button('Generate draft'));
  expect(document.querySelector('[data-field-link]')?.textContent).toBe('Destination');
  expect(synthesize).not.toHaveBeenCalled();
  expect(screen.queryByRole('option', { name: /View only/ })).toBeNull();
  expect(screen.getByRole('option', { name: /Investigation.*Your organization/ })).toBeTruthy();
  destination(second);
  fireEvent.click(button('Generate draft'));
  await screen.findByText('Synthesizing the whole conversation…');
  expect(button('Generate draft').disabled).toBe(true);
  fireEvent.click(button('Generate draft'));
  expect(synthesize).toHaveBeenCalledExactlyOnceWith(ticketId, {
    sourceConversationId: null, output: { kind: 'conversation', conversationId: second }, expectedDraftRevision: 0,
  });
  savePrepared(second, 1, 'Prepared investigation');
  await act(async () => pending.resolve(succeeded(1)));
  expect((await namedEditor()).value).toBe('Prepared investigation');
  expect(window.location.search).toContain(second);
  expect(api.saveTicketConversationDraft).not.toHaveBeenCalled();
  api.saveTicketConversationDraft.mockResolvedValueOnce({ ok: true, result: 2 });
  fireEvent.change(await namedEditor(), { target: { value: 'Edited prepared draft' } });
  await waitFor(() => expect(api.saveTicketConversationDraft).toHaveBeenCalledWith(ticketId, second, {
    expectedRevision: 1,
    payload: expect.objectContaining({ content: expect.stringContaining('Edited prepared draft') }),
  }), { timeout: 2_000 });
  expect(api.publishTicketConversationDraft).not.toHaveBeenCalled();
});

it('refreshes the current composer and requires separate consent for the next regeneration', async () => {
  render(view());
  await open();
  fireEvent.click(button('Cancel'));
  navigate(first);
  const editor = await namedEditor();
  expect(editor.value).toBe('');
  synthesize.mockImplementationOnce(async () => {
    savePrepared(first, 1, 'Prepared triage');
    return succeeded(1);
  });
  await open();
  destination(first);
  fireEvent.click(button('Generate draft'));
  await waitFor(async () => expect((await namedEditor()).value).toBe('Prepared triage'));
  await open();
  destination(first);
  fireEvent.click(button('Generate draft'));
  await screen.findByText('Generating will replace this saved draft.');
  fireEvent.click(button('Cancel'));
  expect(synthesize).toHaveBeenCalledTimes(1);
  expect((await namedEditor()).value).toBe('Prepared triage');
  expect(api.saveTicketConversationDraft).not.toHaveBeenCalled();
});

it('binds confirmation to the reviewed revision across repeated conflicts and destination changes', async () => {
  render(view());
  savePrepared(first, 1, 'Original prepared draft');
  savePrepared(second, 3, 'Other prepared draft');
  await open();
  destination(first);
  fireEvent.click(button('Generate draft'));
  await screen.findByText('Original prepared draft');
  destination(second);
  expect(button('Generate draft')).toBeTruthy();
  fireEvent.click(button('Generate draft'));
  await screen.findByText('Other prepared draft');
  expect(synthesize).not.toHaveBeenCalled();

  const pending = deferred<{ status: 'conflict' }>();
  synthesize.mockReturnValueOnce(pending.promise);
  fireEvent.click(button('Replace draft and generate'));
  await screen.findByText('Synthesizing the whole conversation…');
  savePrepared(second, 4, 'Newer saved work');
  await act(async () => pending.resolve({ status: 'conflict' }));
  await screen.findByText('Newer saved work');
  savePrepared(second, 5, 'Even newer saved work');
  fireEvent.click(button('Replace draft and generate'));
  await screen.findByText('Even newer saved work');
  expect(synthesize).toHaveBeenCalledTimes(1);
  synthesize.mockResolvedValueOnce({ status: 'discarded' });
  fireEvent.click(button('Replace draft and generate'));
  await screen.findByText(/conversation or its access changed/);
  expect(synthesize.mock.calls.map(([, request]) => [
    request.expectedDraftRevision, request.confirmedReplacementRevision,
  ])).toEqual([[3, 3], [5, 5]]);
  expect(stored.get(second)?.payload?.content).toBe('Even newer saved work');
});

it.each([false, true])('preserves intervening named edits and asks before replacing them (dismissed: %s)', async (dismissed) => {
  const pending = deferred<ReturnType<typeof succeeded>>();
  synthesize.mockReturnValueOnce(pending.promise);
  render(view());
  await screen.findByRole('button', { name: 'Synthesize' });
  navigate(first);
  const editor = await namedEditor();
  await open();
  destination(first);
  fireEvent.click(button('Generate draft'));
  await screen.findByText('Synthesizing the whole conversation…');
  if (dismissed) dismissProgress();
  fireEvent.change(editor, { target: { value: 'Typed while generating' } });
  savePrepared(first, 1, 'Generated result');
  await act(async () => pending.resolve(succeeded(1)));
  if (!dismissed) {
    await screen.findByText(/draft or editor changed/);
    fireEvent.click(button('Cancel'));
  }
  expect(await namedEditor()).toBe(editor);
  expect(editor.value).toBe('Typed while generating');
  const useSaved = await screen.findByRole('button', { name: 'Use the saved version' }, { timeout: 2_000 });
  expect(editor.value).toBe('Typed while generating');
  fireEvent.click(useSaved);
  await waitFor(async () => expect((await namedEditor()).value).toBe('Generated result'));
  expect(api.publishTicketConversationDraft).not.toHaveBeenCalled();
});

it('waits for a pending autosave before letting the author review its revision for replacement', async () => {
  const saving = deferred<Awaited<ReturnType<TicketNamedConversationMethods['saveTicketConversationDraft']>>>();
  api.saveTicketConversationDraft.mockReturnValueOnce(saving.promise);
  render(view());
  await screen.findByRole('button', { name: 'Synthesize' });
  navigate(first);
  fireEvent.change(await namedEditor(), { target: { value: 'Pending autosave' } });
  await waitFor(() => expect(api.saveTicketConversationDraft).toHaveBeenCalled(), { timeout: 2_000 });
  await open();
  destination(first);
  fireEvent.click(button('Generate draft'));
  await screen.findByText(/destination editor has pending changes/);
  expect(synthesize).not.toHaveBeenCalled();

  stored.set(first, { revision: 1, payload: api.saveTicketConversationDraft.mock.calls[0][2].payload });
  await act(async () => saving.resolve({ ok: true, result: 1 }));
  fireEvent.click(button('Generate draft'));
  await screen.findByText('Generating will replace this saved draft.');
  expect(synthesize).not.toHaveBeenCalled();
  fireEvent.click(button('Cancel'));
  expect((await namedEditor()).value).toBe('Pending autosave');
});

it.each([false, true])('inserts the newly saved main-stream draft after dismissal (cached: %s)', async (cached) => {
  if (cached) savePrepared(null, 1, 'Old prepared draft');
  const pending = deferred<ReturnType<typeof succeeded>>();
  synthesize.mockReturnValueOnce(pending.promise);
  render(view());
  const native = screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'Native draft' });
  fireEvent.change(native, { target: { value: '' } });
  if (cached) await screen.findByRole('button', { name: 'Insert prepared draft' });
  else expect(screen.queryByRole('button', { name: 'Insert prepared draft' })).toBeNull();
  await open();

  destination('ticket');
  fireEvent.click(button('Generate draft'));
  if (cached) {
    await screen.findByText('Old prepared draft');
    fireEvent.click(button('Replace draft and generate'));
  }
  await screen.findByText('Synthesizing the whole conversation…');
  expect(synthesize).toHaveBeenCalledExactlyOnceWith(ticketId, {
    sourceConversationId: null, output: { kind: 'ticket_stream' },
    expectedDraftRevision: cached ? 1 : 0,
    ...(cached ? { confirmedReplacementRevision: 1 } : {}),
  });
  dismissProgress();
  expect(screen.queryByRole('dialog', { name: 'Synthesize' })).toBeNull();
  savePrepared(null, 2, 'New prepared draft');
  await act(async () => pending.resolve(succeeded(2)));

  expect(screen.queryByRole('dialog', { name: 'Synthesize' })).toBeNull();
  expect(native.value).toBe('');
  fireEvent.click(await screen.findByRole('button', { name: 'Insert prepared draft' }));
  expect(native.value).toBe('New prepared draft');
  expect(api.sharing.consumePreparedTicketConversationDraft).not.toHaveBeenCalled();
});

it('delivers a saved draft to the unchanged named editor after dismissal and allows further editing', async () => {
  const pending = deferred<ReturnType<typeof succeeded>>();
  synthesize.mockReturnValueOnce(pending.promise);
  render(view());
  await screen.findByRole('button', { name: 'Synthesize' });
  navigate(first);
  expect((await namedEditor()).value).toBe('');
  await open();
  destination(first);
  fireEvent.click(button('Generate draft'));
  await screen.findByText('Synthesizing the whole conversation…');
  dismissProgress();
  savePrepared(first, 1, 'Prepared after dismissal');
  await act(async () => pending.resolve(succeeded(1)));

  expect(screen.queryByRole('dialog', { name: 'Synthesize' })).toBeNull();
  const editor = await namedEditor();
  expect(editor.value).toBe('Prepared after dismissal');
  api.saveTicketConversationDraft.mockResolvedValueOnce({ ok: true, result: 2 });
  fireEvent.change(editor, { target: { value: 'Edited after delivery' } });
  await waitFor(() => expect(api.saveTicketConversationDraft).toHaveBeenCalledWith(ticketId, first, {
    expectedRevision: 1,
    payload: expect.objectContaining({ content: expect.stringContaining('Edited after delivery') }),
  }), { timeout: 2_000 });
  expect(api.publishTicketConversationDraft).not.toHaveBeenCalled();
});

it.each([false, true])('refreshes only an unchanged named destination opened after dismissal (edited: %s)', async (edited) => {
  const pending = deferred<ReturnType<typeof succeeded>>();
  synthesize.mockReturnValueOnce(pending.promise);
  render(view());
  await open();
  destination(second);
  fireEvent.click(button('Generate draft'));
  await screen.findByText('Synthesizing the whole conversation…');
  dismissProgress();
  navigate(second);
  const editor = await namedEditor();
  expect(editor.value).toBe('');
  if (edited) fireEvent.change(editor, { target: { value: 'Technician draft' } });

  savePrepared(second, 1, 'Prepared after opening the destination');
  await act(async () => pending.resolve(succeeded(1)));
  expect((await namedEditor()).value).toBe(edited ? 'Technician draft' : 'Prepared after opening the destination');
  expect(screen.queryByRole('dialog', { name: 'Synthesize' })).toBeNull();
  expect(api.getTicketConversation).toHaveBeenCalledTimes(1);
  expect(api.publishTicketConversationDraft).not.toHaveBeenCalled();
});

it('refreshes the manually opened destination if its initial draft read is still pending', async () => {
  const pending = deferred<ReturnType<typeof succeeded>>();
  synthesize.mockReturnValueOnce(pending.promise);
  render(view());
  await open();
  destination(second);
  fireEvent.click(button('Generate draft'));
  await screen.findByText('Synthesizing the whole conversation…');
  dismissProgress();

  const initialRead = deferred<Awaited<ReturnType<typeof api.getTicketConversationDraft>>>();
  const readDraft = api.getTicketConversationDraft.getMockImplementation()!;
  api.getTicketConversationDraft.mockImplementation((ownerId, conversationId) => {
    if (conversationId !== second) return readDraft(ownerId, conversationId);
    api.getTicketConversationDraft.mockImplementation(readDraft);
    return initialRead.promise;
  });
  api.getTicketConversationDraft.mockClear();
  navigate(second);
  await waitFor(() => expect(api.getTicketConversationDraft).toHaveBeenCalledWith(ticketId, second));

  savePrepared(second, 1, 'Prepared during initial load');
  await act(async () => pending.resolve(succeeded(1)));
  await act(async () => initialRead.resolve({ ok: true, result: { revision: 0, payload: null } }));
  expect((await namedEditor()).value).toBe('Prepared during initial load');
  expect(screen.queryByRole('dialog', { name: 'Synthesize' })).toBeNull();
  expect(api.getTicketConversation).toHaveBeenCalledTimes(1);
});

it('leaves the named editor alone if the generated draft has already been superseded', async () => {
  const pending = deferred<ReturnType<typeof succeeded>>();
  synthesize.mockReturnValueOnce(pending.promise);
  render(view());
  await screen.findByRole('button', { name: 'Synthesize' });
  navigate(first);
  const editor = await namedEditor();
  await open();
  destination(first);
  fireEvent.click(button('Generate draft'));
  await screen.findByText('Synthesizing the whole conversation…');
  dismissProgress();
  savePrepared(first, 2, 'Later saved edit');
  await act(async () => pending.resolve(succeeded(1)));
  expect(await namedEditor()).toBe(editor);
  expect(editor.value).toBe('');
  navigate('ticket');
  await screen.findByRole('button', { name: 'Synthesize' });
  navigate(first);
  expect((await namedEditor()).value).toBe('Later saved edit');
});

it('keeps the current named editor when the technician changes conversation during generation', async () => {
  const pending = deferred<ReturnType<typeof succeeded>>();
  synthesize.mockReturnValueOnce(pending.promise);
  savePrepared(first, 1, 'Current conversation draft');
  render(view());
  await open();
  destination(second);
  fireEvent.click(button('Generate draft'));
  await screen.findByText('Synthesizing the whole conversation…');
  navigate(first);
  const currentEditor = await namedEditor();
  savePrepared(second, 1, 'Late result');
  await act(async () => pending.resolve(succeeded(1)));
  expect(await namedEditor()).toBe(currentEditor);
  expect(currentEditor.value).toBe('Current conversation draft');
  expect(screen.queryByRole('dialog', { name: 'Synthesize' })).toBeNull();
  expect(api.getTicketConversation).not.toHaveBeenCalledWith(expect.anything(), second, expect.anything());
});

it('does not refresh or navigate the next ticket after a late completion', async () => {
  const pending = deferred<ReturnType<typeof succeeded>>();
  synthesize.mockReturnValueOnce(pending.promise);
  const { rerender } = render(view());
  await open();
  destination('ticket');
  fireEvent.click(button('Generate draft'));
  await screen.findByText('Synthesizing the whole conversation…');
  rerender(view({ id: 'other-ticket' }));
  await screen.findByRole('button', { name: 'Synthesize' });
  api.getTicketConversationDraft.mockClear();
  savePrepared(null, 1, 'Original ticket only');
  await act(async () => pending.resolve(succeeded(1)));
  expect(screen.queryByRole('dialog', { name: 'Synthesize' })).toBeNull();
  expect(screen.queryByRole('button', { name: 'Insert prepared draft' })).toBeNull();
  expect(screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'Native draft' }).value).toBe('Original native reply');
  expect(api.getTicketConversationDraft).not.toHaveBeenCalled();
});

it('refreshes a main-stream destination after returning from the named source during generation', async () => {
  const pending = deferred<ReturnType<typeof succeeded>>();
  synthesize.mockReturnValueOnce(pending.promise);
  render(view());
  await screen.findByRole('button', { name: 'Synthesize' });
  navigate(first);
  await namedEditor();
  await open();
  destination('ticket');
  fireEvent.click(button('Generate draft'));
  await screen.findByText('Synthesizing the whole conversation…');
  navigate('ticket');
  const native = screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'Native draft' });
  fireEvent.change(native, { target: { value: '' } });
  await screen.findByRole('button', { name: 'Synthesize' });
  savePrepared(null, 1, 'Prepared from triage');
  await act(async () => pending.resolve(succeeded(1)));
  expect(screen.queryByRole('dialog', { name: 'Synthesize' })).toBeNull();
  fireEvent.click(await screen.findByRole('button', { name: 'Insert prepared draft' }));
  expect(native.value).toBe('Prepared from triage');
});

it('refreshes S20 insertion for the main stream and preserves typed native text until separate consent', async () => {
  render(view());
  await open();
  destination('ticket');
  synthesize.mockImplementationOnce(async () => {
    savePrepared(null, 1, 'Prepared main stream');
    return succeeded(1);
  });
  fireEvent.click(button('Generate draft'));
  fireEvent.click(await screen.findByRole('button', { name: 'Insert prepared draft' }));
  fireEvent.click(button('Cancel'));
  const native = screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'Native draft' });
  expect(native.value).toBe('Original native reply');
  fireEvent.click(button('Insert prepared draft'));
  fireEvent.click(button('Replace editor text'));
  expect(native.value).toBe('Prepared main stream');
  expect(api.sharing.consumePreparedTicketConversationDraft).not.toHaveBeenCalled();
});

it.each([
  ['refused', /whole conversation could not be used/],
  ['failed', /could not be generated/],
  ['discarded', /conversation or its access changed/],
] as const)('explains a %s result and keeps existing draft and editor content', async (status, explanation) => {
  savePrepared(first, 1, 'Existing named draft');
  const pending = deferred<{ status: typeof status }>();
  synthesize.mockReturnValueOnce(pending.promise);
  render(view());
  await screen.findByRole('button', { name: 'Synthesize' });
  navigate(first);
  const editor = await namedEditor();
  await open();
  destination(first);
  fireEvent.click(button('Generate draft'));
  await screen.findByText('Generating will replace this saved draft.');
  fireEvent.click(button('Replace draft and generate'));
  await screen.findByText('Synthesizing the whole conversation…');
  await act(async () => pending.resolve({ status }));
  await screen.findByText(explanation);
  fireEvent.click(button('Cancel'));
  expect(await namedEditor()).toBe(editor);
  expect(editor.value).toBe('Existing named draft');
  expect(stored.get(first)?.payload?.content).toBe('Existing named draft');
  expect(api.publishTicketConversationDraft).not.toHaveBeenCalled();
});

it('shows an explanation and removes the trigger if synthesis becomes unavailable', async () => {
  synthesize.mockResolvedValueOnce({ status: 'unavailable' });
  render(view());
  await open();
  destination(first);
  fireEvent.click(button('Generate draft'));
  await screen.findByText(/Synthesis is unavailable now/);
  expect(button('Generate draft').disabled).toBe(true);
  fireEvent.click(button('Cancel'));
  expect(screen.queryByRole('button', { name: 'Synthesize' })).toBeNull();
});

it.each(['flag off', 'read only', 'AI unavailable'])('keeps normal conversations usable with %s', async (condition) => {
  if (condition === 'AI unavailable') available.mockResolvedValue(false);
  render(view({ enable: condition !== 'flag off', readOnly: condition === 'read only' }));
  await waitFor(() => expect(screen.getByRole('option', { name: /Triage/ })).toBeTruthy());
  navigate(first);
  expect(await screen.findByRole('heading', { name: 'Triage' })).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Synthesize' })).toBeNull();
  if (condition !== 'AI unavailable') expect(available).not.toHaveBeenCalled();
});

it.each([
  ['Entry', 'other', 'Enter', 'dismiss'],
  ['Entry', 'mac', 's', 'unmount'],
  ['Grid', 'other', 's', 'unmount'],
  ['Grid', 'mac', 'Enter', 'dismiss'],
] as const)('guards the %s reply from %s shortcuts and restores %s after %s', async (layout, platform, key, close) => {
  const publish = vi.fn(async () => true);
  const shared = {
    conversations: [], userMap: {}, contactMap: {}, editorKey: 0, isEditing: false, currentComment: null,
    onNewCommentContentChange: vi.fn(), onAddNewComment: publish, onContentChange: vi.fn(),
  };
  const native = layout === 'Entry' ? (
    <TicketConversation {...shared} id="entry" ticket={{ ticket_id: ticketId, tenant: 'tenant', client_id: 'client' }} documents={[]}
      currentUser={{ id: 'author', name: 'Author' }} activeTab="all-comments"
      onTabChange={vi.fn()} onEdit={vi.fn()} onSave={vi.fn()} onClose={vi.fn()} onDelete={vi.fn()} />
  ) : (
    <BentoTimelineTile {...shared} id="grid" ticketId={ticketId} contactFirstName="Reporter" initialOrder="asc"
      onSaveComment={vi.fn()} onCloseEdit={vi.fn()} onEditComment={vi.fn()} onDeleteComment={vi.fn()} />
  );
  const page = (enable: boolean) => (
    <KeyboardShortcutsProvider platform={platform}>
      <Suspense fallback={null}>{view({ enable, children: native })}</Suspense>
    </KeyboardShortcutsProvider>
  );
  const { rerender } = render(page(true));

  const addId = layout === 'Entry' ? 'entry-show-comment-editor-btn' : 'grid-composer-dock-trigger';
  await waitFor(() => expect(document.getElementById(addId)).toBeTruthy());
  fireEvent.click(document.getElementById(addId)!);
  const editor = await screen.findByRole<HTMLTextAreaElement>('textbox', { name: 'Named draft' });
  fireEvent.change(editor, { target: { value: 'Unsent native reply' } });
  await open();
  destination(first);
  const picker = document.getElementById('navigator-synthesize-dialog-destination')!;
  picker.focus();
  const press = (target: HTMLElement, shortcut: 'Enter' | 's') => fireEvent.keyDown(target, {
    key: shortcut, code: shortcut === 's' ? 'KeyS' : 'Enter', ctrlKey: platform === 'other', metaKey: platform === 'mac',
  });
  press(picker, 'Enter');
  press(picker, 's');
  expect(publish).not.toHaveBeenCalled();
  expect(synthesize).not.toHaveBeenCalled();
  expect(editor.value).toBe('Unsent native reply');
  const pending = deferred<{ status: 'refused' }>();
  if (close === 'dismiss') {
    synthesize.mockReturnValueOnce(pending.promise);
    fireEvent.click(button('Generate draft'));
    await screen.findByText('Synthesizing the whole conversation…');
    dismissProgress();
  } else rerender(page(false));
  expect(screen.queryByRole('dialog', { name: 'Synthesize' })).toBeNull();
  expect(editor.value).toBe('Unsent native reply');
  editor.focus();
  press(editor, key);
  await waitFor(() => expect(publish).toHaveBeenCalledTimes(1));
  expect(shared.onNewCommentContentChange).toHaveBeenCalledWith(createTicketRichTextParagraph('Unsent native reply'));
  if (close === 'dismiss') {
    await act(async () => pending.resolve({ status: 'refused' }));
    expect(screen.queryByRole('dialog', { name: 'Synthesize' })).toBeNull();
  }
});
