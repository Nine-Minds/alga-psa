import React, { createRef } from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BlockNoteEditor, PartialBlock } from '@blocknote/core';
import type { ITicket } from '@alga-psa/types';
import { DismissGuardProvider, useDismissGuard } from '@alga-psa/ui/components/DismissGuard';
import { UnsavedChangesProvider, useUnsavedChanges } from '@alga-psa/ui/context/UnsavedChangesContext';
import { KeyboardShortcutsProvider } from '@alga-psa/ui/keyboard-shortcuts';
import { composeTicketDataSource } from '../../../lib/ticketDataSource';
import { nativeTicketDataSource } from '../../../lib/nativeTicketDataSource';
import TicketConversation, { DEFAULT_BLOCK } from '../TicketConversation';
import { TicketDataSourceProvider } from '../TicketDataSourceContext';
import { BentoTimelineTile } from '../bento/BentoTimelineTile';
import type { ComposerAudience } from '../CommentAudienceControl';
import type { TicketComposerHandle, TicketComposerPrefill, TicketComposerPrefillResult } from './useTicketCommentComposer';

// Keep TextEditor and BlockNote real, including initialization, placeholder trimming and replaceBlocks.
let getEditor: () => BlockNoteEditor<any, any, any> | null | undefined;
vi.mock('next/dynamic', () => ({
  default: (loader: () => Promise<React.ComponentType>) => React.lazy(async () => ({ default: await loader() })),
}));
vi.mock('@alga-psa/ui/editor', async () => {
  const editor = await import('@alga-psa/ui/editor/TextEditor');
  const TextEditor = editor.default;
  return {
    TextEditor: (props: React.ComponentProps<typeof TextEditor>) => {
      getEditor = () => props.editorRef?.current;
      return <TextEditor {...props} />;
    },
    DEFAULT_BLOCK: editor.DEFAULT_BLOCK,
  };
});

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn() }),
  usePathname: () => '/msp/tickets/ticket-1',
}));
vi.mock('@alga-psa/ui/lib/i18n/client', () => ({
  useTranslation: () => ({
    t: (key: string, fallback?: string) => typeof fallback === 'string' ? fallback : key,
  }),
  useFormatters: () => ({}),
}));
vi.mock('@alga-psa/ui/components/CustomSelect', () => ({
  default: ({ id, value, onValueChange, options, placeholder }: {
    id: string;
    value: string;
    onValueChange: (value: string) => void;
    options: { value: string; label: string }[];
    placeholder: string;
  }) => (
    <select id={id} value={value} onChange={(event) => onValueChange(event.currentTarget.value)}>
      <option value="">{placeholder}</option>
      {options.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
    </select>
  ),
}));
vi.mock('@alga-psa/core/context/DocumentsCrossFeatureContext', () => ({
  useDocumentsCrossFeature: () => ({ deleteDocument: vi.fn() }),
}));
vi.mock('@alga-psa/user-composition/actions', () => ({
  searchUsersForMentions: vi.fn(async () => []),
}));
vi.mock('../../../actions/comment-actions/commentReactionActions', () => ({
  toggleCommentReaction: vi.fn(),
  getCommentsReactionsBatch: vi.fn(async () => ({})),
}));
vi.mock('../../cannedResponses/useCannedResponseSnippets', () => ({
  useCannedResponseSnippets: () => undefined,
}));
vi.mock('../CommentItem', () => ({ default: () => null }));

beforeEach(() => {
  vi.stubGlobal('matchMedia', vi.fn(() => ({
    matches: false,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  })));
});
afterEach(() => vi.unstubAllGlobals());

function GuardedScreen({ children, onDismiss, onNavigate }: {
  children: React.ReactNode;
  onDismiss: () => void;
  onNavigate: () => void;
}) {
  const dismiss = useDismissGuard({ id: 'test-drawer', isOpen: true, onClose: onDismiss });
  const unsaved = useUnsavedChanges();
  return (
    <DismissGuardProvider value={dismiss.registry}>
      <button type="button" onClick={dismiss.requestClose}>Close drawer</button>
      <button type="button" onClick={() => unsaved.confirmNavigation(onNavigate)}>Next ticket</button>
      {children}
      {dismiss.confirmElement}
    </DismissGuardProvider>
  );
}

const hosts = [
  { name: 'Classic', open: 'show-comment-editor-btn', send: 'add-comment-btn', cancel: 'cancel-comment-btn', audience: 'audience-select', resolution: 'resolution-toggle' },
  { name: 'Bento', open: 'add-comment-btn', send: 'composer-send', cancel: 'composer-cancel', audience: 'composer-audience', resolution: 'composer-resolution-toggle' },
];

const stringDraft = (content: string): PartialBlock[] => [{ type: 'paragraph', content }];
const inlineDraft = (text: string): PartialBlock[] => [{ type: 'paragraph', content: [{ type: 'text', text, styles: {} }] }];
const allAudiences = ['requester', 'shared_it', 'organization_private'] satisfies ComposerAudience[];

function setup(host: typeof hosts[number], audiences: ComposerAudience[] = allAudiences, activeTab = 'all-comments', portal = false, platform: 'mac' | 'other' = 'other') {
  const handle = createRef<TicketComposerHandle>();
  const onContent = vi.fn<(content: PartialBlock[]) => void>();
  const onSubmit = vi.fn(async () => false);
  const onDismiss = vi.fn();
  const onNavigate = vi.fn();
  const sharedProps = {
    id: 'ticket',
    conversations: [],
    userMap: {},
    contactMap: {},
    isEditing: false,
    currentComment: null,
    editorKey: 1,
    composerHandleRef: handle,
    onNewCommentContentChange: onContent,
    onAddNewComment: onSubmit,
    onContentChange: vi.fn(),
  };
  const dataSource = composeTicketDataSource(nativeTicketDataSource, {
    conversation: { audiences },
    activity: { getTicketTimelineEntries: vi.fn(async () => []) },
  });
  const view = render(
    <KeyboardShortcutsProvider platform={platform}>
      <UnsavedChangesProvider>
        <GuardedScreen onDismiss={onDismiss} onNavigate={onNavigate}>
          <TicketDataSourceProvider dataSource={dataSource}>
            {host.name === 'Classic' ? (
              <TicketConversation
                {...sharedProps}
                ticket={{ ticket_id: 'ticket-1' } as ITicket}
                documents={[]}
                currentUser={{ id: 'user-1' }}
                activeTab={activeTab}
                hideInternalTab={portal}
                onTabChange={vi.fn()}
                onEdit={vi.fn()}
                onSave={vi.fn()}
                onClose={vi.fn()}
                onDelete={vi.fn()}
              />
            ) : (
              <BentoTimelineTile
                {...sharedProps}
                ticketId="ticket-1"
                initialOrder="desc"
                onSaveComment={vi.fn()}
                onCloseEdit={vi.fn()}
                onEditComment={vi.fn()}
                onDeleteComment={vi.fn()}
              />
            )}
          </TicketDataSourceProvider>
        </GuardedScreen>
      </UnsavedChangesProvider>
    </KeyboardShortcutsProvider>,
  );
  const byId = (suffix: string) => document.getElementById(`ticket-${suffix}`)!;
  const editor = () => view.container.querySelector<HTMLElement>('.block-note-editor')!;
  return {
    handle,
    onContent,
    onSubmit,
    onDismiss,
    onNavigate,
    editor,
    send: () => byId(host.send),
    cancel: () => byId(host.cancel),
    audience: () => byId(host.audience) as HTMLSelectElement,
    resolution: () => byId(host.resolution),
    async open() {
      fireEvent.click(byId(host.open));
      await waitFor(() => expect(editor()).toBeInTheDocument());
    },
    prefill(prefill: TicketComposerPrefill, options?: { replace: boolean }) {
      let result: TicketComposerPrefillResult | undefined;
      act(() => { result = handle.current!.prefill(prefill, options); });
      return result;
    },
  };
}

describe.each(hosts)('$name composer prefill', (host) => {
  it.each([
    { label: 'Shared IT resolution', initialDraft: false, resolution: true, audiences: allAudiences },
    { label: 'dirty Requester draft replaced by a Shared IT resolution', initialDraft: true, resolution: true, audiences: allAudiences },
    { label: 'audience absent from the configured list', initialDraft: false, resolution: false, audiences: ['requester', 'organization_private'] as ComposerAudience[] },
  ])('requires an explicit new destination for $label', async ({ initialDraft, resolution, audiences }) => {
    const composer = setup(host, audiences);
    await composer.open();
    fireEvent.change(composer.audience(), { target: { value: 'requester' } });
    expect(composer.audience().value).toBe('requester');

    const destination: TicketComposerPrefill = {
      content: inlineDraft('Replacement content'),
      resolution,
      audience: 'shared_it',
    };
    if (initialDraft) {
      expect(composer.prefill({ content: inlineDraft('Existing Requester draft') })).toEqual({ ok: true });
      expect(composer.prefill(destination)).toEqual({ ok: false, reason: 'dirty' });
      expect(composer.audience().value).toBe('requester');
      expect(composer.editor()).toHaveTextContent('Existing Requester draft');
      expect(composer.onContent).toHaveBeenLastCalledWith(inlineDraft('Existing Requester draft'));
    }

    expect(composer.prefill(destination, initialDraft ? { replace: true } : undefined)).toEqual({ ok: true });
    expect(composer.editor()).toHaveTextContent('Replacement content');
    expect(composer.onContent).toHaveBeenLastCalledWith(destination.content);
    expect(composer.resolution()).toHaveAttribute('data-state', resolution ? 'checked' : 'unchecked');
    // The shortcut reaches the actual submit handler even when the button is disabled.
    const submit = { key: 'Enter', code: 'Enter', ctrlKey: true };
    expect(fireEvent.keyDown(composer.editor(), submit)).toBe(false);
    expect(composer.onSubmit).not.toHaveBeenCalled();
    expect(composer.audience().value).toBe('');
    expect(composer.send()).toBeDisabled();
    fireEvent.click(composer.send());
    expect(composer.onSubmit).not.toHaveBeenCalled();

    fireEvent.change(composer.audience(), { target: { value: 'organization_private' } });
    expect(composer.send()).toBeEnabled();
    fireEvent.click(composer.send());
    await waitFor(() => expect(composer.onSubmit).toHaveBeenCalledExactlyOnceWith(
      true, resolution, null, undefined, null, undefined, 'organization_private',
    ));
  });

  it.each(['closed', 'mounted'])('keeps a string prefill in sync when %s', async (initialState) => {
    const composer = setup(host);
    if (initialState === 'mounted') {
      await composer.open();
      expect(composer.editor().textContent?.trim()).toBe('');
      expect(composer.handle.current!.hasContent()).toBe(false);
    }

    expect(composer.prefill({ content: stringDraft('  Draft with spacing  '), audience: 'requester' })).toEqual({ ok: true });
    await waitFor(() => expect(composer.editor()?.textContent).toBe('  Draft with spacing  '));
    expect(composer.onContent).toHaveBeenCalledExactlyOnceWith(inlineDraft('  Draft with spacing  '));
    expect(composer.handle.current!.isOpen()).toBe(true);
    expect(composer.handle.current!.hasContent()).toBe(true);
    expect(composer.send()).toBeEnabled();

    fireEvent.click(screen.getByRole('button', { name: 'Close drawer' }));
    expect(composer.onDismiss).not.toHaveBeenCalled();
    fireEvent.click(await screen.findByRole('button', { name: 'Keep editing' }));
    fireEvent.click(screen.getByRole('button', { name: 'Next ticket' }));
    expect(composer.onNavigate).not.toHaveBeenCalled();
    fireEvent.click(await screen.findByRole('button', { name: 'Stay' }));

    expect(composer.prefill({ content: stringDraft('New draft') })).toEqual({ ok: false, reason: 'dirty' });
    expect(composer.editor().textContent).toBe('  Draft with spacing  ');
    expect(composer.prefill({ content: stringDraft('New draft') }, { replace: true })).toEqual({ ok: true });
    expect(composer.editor().textContent).toBe('New draft');
    expect(composer.onContent).toHaveBeenLastCalledWith(inlineDraft('New draft'));
    expect(composer.handle.current!.hasContent()).toBe(true);
    expect(composer.send()).toBeEnabled();
  });

  it.each(['', '  \t '])('keeps blank string content clean (%j)', async (blank) => {
    const composer = setup(host);
    function expectBlankDraft() {
      expect(composer.editor().textContent?.trim()).toBe('');
      expect(composer.handle.current!.hasContent()).toBe(false);
      if (host.name === 'Bento') {
        expect(composer.send()).toBeDisabled();
        fireEvent.click(composer.send());
        fireEvent.keyDown(composer.editor(), { key: 'Enter', code: 'Enter', ctrlKey: true });
        expect(composer.onSubmit).not.toHaveBeenCalled();
      }
    }
    expect(composer.prefill({ content: stringDraft(blank), audience: 'requester' })).toEqual({ ok: true });
    await waitFor(() => expect(composer.editor()).toBeInTheDocument());
    expectBlankDraft();

    fireEvent.click(screen.getByRole('button', { name: 'Close drawer' }));
    expect(composer.onDismiss).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('button', { name: 'Next ticket' }));
    expect(composer.onNavigate).toHaveBeenCalledTimes(1);
    expect(composer.prefill({ content: inlineDraft('Inline draft') })).toEqual({ ok: true });
    expect(composer.editor()).toHaveTextContent('Inline draft');
    expect(composer.handle.current!.hasContent()).toBe(true);
    expect(composer.send()).toBeEnabled();
    expect(composer.prefill({ content: stringDraft(blank) }, { replace: true })).toEqual({ ok: true });
    expectBlankDraft();
  });

  it.each([
    { initialState: 'closed', deep: false },
    { initialState: 'mounted', deep: false },
    { initialState: 'closed', deep: true },
    { initialState: 'mounted', deep: true },
  ])('reports edited nested-only content with both guards when $initialState (deeper nesting: $deep)', async ({ initialState, deep }) => {
    const composer = setup(host);
    if (initialState === 'mounted') {
      await composer.open();
      const editor = getEditor()!;
      act(() => { editor.updateBlock(editor.document[0].id, { content: 'Previous draft' }); });
      expect(composer.editor()).toHaveTextContent('Previous draft');
    }

    const child = (content: PartialBlock): PartialBlock => ({
      id: 'middle', type: 'paragraph', content: [], children: [content],
    });
    const text: PartialBlock = { id: 'nested-text', type: 'paragraph', content: 'Original nested text' };
    const content: PartialBlock[] = [{
      id: 'parent', type: 'paragraph', content: [], children: [deep ? child(text) : text],
    }];
    expect(composer.prefill({ content, audience: 'requester' }, { replace: true })).toEqual({ ok: true });
    await waitFor(() => expect(composer.editor()).toHaveTextContent('Original nested text'));

    // Use a document transaction through the actual BlockNote instance. This
    // runs TextEditor's onChange, including the same trimming as a typed edit.
    const editor = getEditor()!;
    act(() => {
      editor.updateBlock('nested-text', { content: 'Edited nested text' });
      editor.insertBlocks([{ id: 'placeholder', type: 'paragraph' }], 'parent', 'after');
    });
    expect(composer.editor()).toHaveTextContent('Edited nested text');
    expect(editor.getBlock('placeholder')).toBeDefined();
    const editedText = expect.objectContaining({
      id: 'nested-text',
      content: [{ type: 'text', text: 'Edited nested text', styles: {} }],
    });
    const expectedChild = deep
      ? expect.objectContaining({ id: 'middle', content: [], children: [editedText] })
      : editedText;
    const expectedContent = [expect.objectContaining({
      id: 'ticket-prefill-parent',
      content: [],
      children: [expectedChild],
    })];

    expect.soft(composer.onContent).toHaveBeenLastCalledWith(expectedContent);
    expect.soft(composer.handle.current!.hasContent()).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'Close drawer' }));
    expect.soft(composer.onDismiss).not.toHaveBeenCalled();
    const keepEditing = screen.queryByRole('button', { name: 'Keep editing' });
    if (keepEditing) fireEvent.click(keepEditing);
    fireEvent.click(screen.getByRole('button', { name: 'Next ticket' }));
    expect.soft(composer.onNavigate).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Stay' }));
  });

  it('uses ordinary trimming for a new draft after discarding a prefill', async () => {
    const composer = setup(host);
    expect(composer.prefill({ content: [] })).toEqual({ ok: true });
    await waitFor(() => expect(composer.editor()).toBeInTheDocument());
    await act(async () => { fireEvent.click(composer.cancel()); });
    expect(composer.editor()).toBeNull();

    await composer.open();
    const editor = getEditor()!;
    const parent = editor.document[0].id;
    act(() => { editor.updateBlock(parent, { children: stringDraft('Ordinary nested text') }); });
    expect(composer.editor()).toHaveTextContent('Ordinary nested text');
    expect(composer.onContent).toHaveBeenLastCalledWith(DEFAULT_BLOCK);
    expect(composer.handle.current!.hasContent()).toBe(false);
  });

  it.each([false, true])('protects an ordinary nested-only draft (deeper nesting: %s)', async (deep) => {
    const composer = setup(host);
    await composer.open();
    fireEvent.change(composer.audience(), { target: { value: 'requester' } });
    fireEvent.click(composer.resolution());

    const editor = getEditor()!;
    const text = stringDraft('Ordinary nested text');
    act(() => {
      editor.updateBlock(editor.document[0].id, {
        content: [],
        children: deep ? [{ type: 'paragraph', content: [], children: text }] : text,
      });
    });
    expect(composer.editor()).toHaveTextContent('Ordinary nested text');
    expect(composer.onContent).toHaveBeenLastCalledWith(DEFAULT_BLOCK);
    expect(composer.handle.current!.hasContent()).toBe(false);
    const originalDocument = structuredClone(editor.document);
    const destination: TicketComposerPrefill = {
      content: inlineDraft('Authorized replacement'),
      audience: 'shared_it',
      resolution: false,
    };

    expect(composer.prefill(destination)).toEqual({ ok: false, reason: 'dirty' });
    expect(editor.document).toEqual(originalDocument);
    expect(composer.editor()).toHaveTextContent('Ordinary nested text');
    expect(composer.audience().value).toBe('requester');
    expect(composer.resolution()).toHaveAttribute('data-state', 'checked');
    expect(composer.onContent).toHaveBeenLastCalledWith(DEFAULT_BLOCK);

    expect(composer.prefill(destination, { replace: true })).toEqual({ ok: true });
    expect(editor.document).toMatchObject([
      { ...destination.content[0], children: [] },
      { type: 'paragraph', content: [], children: [] },
    ]);
    expect(composer.editor()).toHaveTextContent('Authorized replacement');
    expect(composer.onContent).toHaveBeenLastCalledWith(destination.content);
    expect(composer.audience().value).toBe('shared_it');
    expect(composer.resolution()).toHaveAttribute('data-state', 'unchecked');
    fireEvent.click(composer.send());
    await waitFor(() => expect(composer.onSubmit).toHaveBeenCalledExactlyOnceWith(
      true, false, null, undefined, null, undefined, 'shared_it',
    ));
  });

  it('preserves rich blocks and a trailing parent with nested text on mount and replacement', async () => {
    const composer = setup(host);
    const richBlocks: PartialBlock[] = [
      { type: 'heading', props: { level: 2 }, content: [{ type: 'text', text: 'Formatted', styles: { bold: true } }] },
      { type: 'paragraph', content: [{ type: 'link', href: 'https://example.com', content: 'Reference' }] },
      { type: 'table', content: { type: 'tableContent', rows: [{ cells: ['Cell'] }] } },
      { type: 'file', props: { name: 'notes.txt', url: '/notes.txt' } },
    ];
    const content: PartialBlock[] = [
      ...richBlocks,
      { type: 'paragraph', id: 'parent', content: '', children: stringDraft('  Nested\nline  ') },
    ];
    const expectedContent = [
      { ...richBlocks[0], id: 'ticket-prefill-' },
      { type: 'paragraph', content: [{
        type: 'link', href: 'https://example.com', content: [{ type: 'text', text: 'Reference', styles: {} }],
      }] },
      { type: 'table', content: {
        type: 'tableContent', rows: [{ cells: [[{ type: 'text', text: 'Cell', styles: {} }]] }],
      } },
      richBlocks[3],
      { type: 'paragraph', id: 'parent', content: [], children: inlineDraft('  Nested\nline  ') },
    ];
    function expectRichEditor() {
      const editor = composer.editor();
      expect(editor.querySelector('h2 strong')).toHaveTextContent('Formatted');
      expect(editor.querySelector('a[href="https://example.com"]')).toHaveTextContent('Reference');
      expect(editor.querySelector('td')).toHaveTextContent('Cell');
      expect(editor).toHaveTextContent('notes.txt');
      const nested = editor.querySelector('[data-id="parent"] .bn-block-group p');
      expect(nested?.textContent).toBe('  Nestedline  ');
      expect(nested?.querySelector('br')).toBeInTheDocument();
      expect(composer.onContent).toHaveBeenLastCalledWith(expectedContent);
      expect(composer.handle.current!.hasContent()).toBe(true);
    }

    expect(composer.prefill({ content, audience: 'requester' })).toEqual({ ok: true });
    await waitFor(() => expect(composer.editor()).toBeInTheDocument());
    expectRichEditor();
    expect(composer.prefill({ content: inlineDraft('Other draft') }, { replace: true })).toEqual({ ok: true });
    expect(composer.prefill({ content }, { replace: true })).toEqual({ ok: true });
    expectRichEditor();
  });
});

describe('Classic prefill resolution', () => {
  it.each([
    { tab: 'all-comments', normal: false },
    { tab: 'resolution', normal: true },
  ])('matches normal opening on $tab, including after cancelling with the opposite toggle', async ({ tab, normal }) => {
    const composer = setup(hosts[0], allAudiences, tab);
    await composer.open();
    expect(composer.resolution()).toHaveAttribute('data-state', normal ? 'checked' : 'unchecked');
    expect(Array.from(composer.audience().options, (option) => option.value)).toEqual(
      ['', ...allAudiences.filter((audience) => !normal || audience !== 'shared_it')],
    );
    fireEvent.click(composer.resolution());
    expect(composer.resolution()).toHaveAttribute('data-state', normal ? 'unchecked' : 'checked');
    await act(async () => { fireEvent.click(composer.cancel()); });
    expect(composer.handle.current!.isOpen()).toBe(false);
    await expectClassicResolutionPrefill(composer, normal);
  });

  it.each([
    { tab: 'all-comments', expected: false },
    { tab: 'resolution', expected: true },
    { tab: 'all-comments', explicit: true, expected: true },
    { tab: 'resolution', explicit: false, expected: false },
    { tab: 'all-comments', openToggle: true, expected: true },
    { tab: 'resolution', openToggle: false, expected: false },
  ])('applies resolution $expected on $tab (explicit: $explicit, open toggle: $openToggle)', async ({
    tab, explicit, openToggle, expected,
  }) => {
    const composer = setup(hosts[0], allAudiences, tab);
    if (openToggle !== undefined) {
      await composer.open();
      fireEvent.click(composer.resolution());
      expect(composer.resolution()).toHaveAttribute('data-state', openToggle ? 'checked' : 'unchecked');
    }
    await expectClassicResolutionPrefill(composer, expected, explicit);
  });
});

async function expectClassicResolutionPrefill(composer: ReturnType<typeof setup>, resolution: boolean, explicit?: boolean) {
  const content = inlineDraft('Classic prefill');
  expect(composer.prefill({ content, audience: 'shared_it', ...(explicit !== undefined && { resolution: explicit }) }))
    .toEqual({ ok: true });
  await waitFor(() => expect(composer.editor()).toHaveTextContent('Classic prefill'));
  expect(composer.resolution()).toHaveAttribute('data-state', resolution ? 'checked' : 'unchecked');
  expect(Array.from(composer.audience().options, (option) => option.value)).toEqual(
    ['', ...allAudiences.filter((audience) => !resolution || audience !== 'shared_it')],
  );
  expect(composer.audience().value).toBe(resolution ? '' : 'shared_it');
  const shortcut = { key: 'Enter', code: 'Enter', ctrlKey: true };
  if (resolution) {
    expect(composer.send()).toBeDisabled();
    fireEvent.keyDown(composer.editor(), shortcut);
    expect(composer.onSubmit).not.toHaveBeenCalled();
    fireEvent.change(composer.audience(), { target: { value: 'requester' } });
  }
  expect(composer.send()).toBeEnabled();
  if (resolution) {
    fireEvent.keyDown(composer.editor(), shortcut);
  } else {
    fireEvent.click(composer.send());
  }
  await waitFor(() => expect(composer.onSubmit).toHaveBeenCalledExactlyOnceWith(
    !resolution, resolution, null, undefined, null, undefined, resolution ? 'requester' : 'shared_it',
  ));
}

it.each(['mac', 'other'] as const)('keeps an existing public portal draft on %s', async (platform) => {
  const composer = setup(hosts[0], ['requester'], 'all-comments', true, platform);
  await composer.open();
  expect(composer.prefill({ content: inlineDraft('Existing portal text'), audience: 'requester' })).toEqual({ ok: true });
  const editor = getEditor()!;
  const original = structuredClone(editor.document);
  const previousContent = composer.onContent.mock.lastCall;
  expect.soft(composer.prefill({ content: inlineDraft('Internal-only material'), visibility: 'internal' }, { replace: true }))
    .toEqual({ ok: false, reason: 'unavailable-audience' });
  expect.soft(composer.editor()).toHaveTextContent('Existing portal text');
  expect.soft(editor.document).toEqual(original);
  expect.soft(composer.onContent.mock.lastCall).toBe(previousContent);
  expect.soft(composer.audience()).toBeNull();
  expect.soft(composer.resolution()).toBeNull();
  const modifier = platform === 'mac' ? { metaKey: true } : { ctrlKey: true };
  for (const key of [{ key: 'Enter', code: 'Enter' }, { key: 's', code: 'KeyS' }]) {
    await act(async () => { fireEvent.keyDown(composer.editor(), { ...key, ...modifier }); });
  }
  await act(async () => { fireEvent.click(composer.send()); });
  expect(composer.onSubmit.mock.calls).toEqual([[false, false], [false, false], [false, false]]);
  expect(composer.onContent).toHaveBeenLastCalledWith(inlineDraft('Existing portal text'));
});
