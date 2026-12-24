import React from 'react';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import type { BlockNoteEditor, PartialBlock } from '@blocknote/core';
import type { IComment, ITicket } from '@alga-psa/types';
import { KeyboardShortcutsProvider } from '@alga-psa/ui/keyboard-shortcuts';
import { FeatureFlagBootstrapProvider } from '@alga-psa/ui/capability/bootstrapContext';
import { DismissGuardProvider, useDismissGuard } from '@alga-psa/ui/components/DismissGuard';
import { UnsavedChangesProvider } from '@alga-psa/ui/context/UnsavedChangesContext';
import type { useRichTextUploadSession } from '@alga-psa/ui/editor/useRichTextUploadSession';
import { composeTicketDataSource } from '../../../lib/ticketDataSource';
import { nativeTicketDataSource } from '../../../lib/nativeTicketDataSource';
import TicketDetails from '../TicketDetails';
import type { ComposerAudience } from '../CommentAudienceControl';
import { TicketDataSourceProvider } from '../TicketDataSourceContext';
import type { TicketComposerHandle } from '../composer/useTicketCommentComposer';
import { entryLayoutBootstrap } from './entryLayoutBootstrap';

const { composerHandleRef, reportDraft, handleEnabled } = vi.hoisted(() => ({
  composerHandleRef: { current: null as TicketComposerHandle | null },
  reportDraft: vi.fn<(content: PartialBlock[]) => void>(),
  handleEnabled: { current: true },
}));
let getEditor: () => BlockNoteEditor<any, any, any> | null | undefined;

// Supply the optional handle at the composer boundary while retaining all of
// TicketDetails' content state and submit wiring.
vi.mock('../TicketConversation', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../TicketConversation')>();
  return {
    ...actual,
    default: (props: React.ComponentProps<typeof actual.default>) => (
      <actual.default {...props} composerHandleRef={handleEnabled.current ? composerHandleRef : undefined} onNewCommentContentChange={(content) => {
        reportDraft(content);
        props.onNewCommentContentChange(content);
      }} />
    ),
  };
});
vi.mock('../bento/BentoTimelineTile', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../bento/BentoTimelineTile')>();
  return {
    ...actual,
    BentoTimelineTile: (props: React.ComponentProps<typeof actual.BentoTimelineTile>) => (
      <actual.BentoTimelineTile {...props} composerHandleRef={handleEnabled.current ? composerHandleRef : undefined} onNewCommentContentChange={(content) => {
        reportDraft(content);
        props.onNewCommentContentChange(content);
      }} />
    ),
  };
});
vi.mock('next/dynamic', () => ({
  default: (loader: () => Promise<React.ComponentType>) => React.lazy(async () => ({ default: await loader() })),
}));
vi.mock('@alga-psa/ui/editor', async () => {
  const editor = await import('@alga-psa/ui/editor/TextEditor');
  const viewer = await import('@alga-psa/ui/editor/RichTextViewer');
  const TextEditor = editor.default;
  return {
    TextEditor: (props: React.ComponentProps<typeof TextEditor>) => {
      const commentEditor = React.useRef<BlockNoteEditor<any, any, any> | null>(null);
      const editorRef = props.editorRef ?? commentEditor;
      getEditor = () => editorRef.current;
      return <TextEditor {...props} editorRef={editorRef} />;
    },
    DEFAULT_BLOCK: editor.DEFAULT_BLOCK,
    RichTextViewer: viewer.default,
  };
});
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
  usePathname: () => '/msp/tickets/ticket-1',
}));
vi.mock('next-auth/react', () => ({
  useSession: () => ({ data: { user: { id: 'user-1' } } }),
}));
vi.mock('@alga-psa/ui', () => ({
  useDrawer: () => ({ openDrawer: vi.fn(), closeDrawer: vi.fn(), replaceDrawer: vi.fn() }),
}));
vi.mock('@alga-psa/ui/context', () => ({
  useSchedulingCallbacks: () => ({}),
  useStopwatch: () => ({ session: null, refresh: vi.fn() }),
  useQuickAddClient: () => ({ renderQuickAddContact: () => null, renderQuickAddInteraction: () => null }),
}));
vi.mock('@alga-psa/ui/lib/i18n/client', () => ({
  useTranslation: () => ({
    t: (key: string, fallback?: string) => typeof fallback === 'string' ? fallback : key,
  }),
  useFormatters: () => ({
    formatDate: String,
    formatDateTime: String,
    formatRelativeTime: String,
  }),
}));
vi.mock('@alga-psa/core/context/DocumentsCrossFeatureContext', () => ({
  useDocumentsCrossFeature: () => ({ getDocumentByTicketId: vi.fn(async () => []), deleteDocument: vi.fn() }),
}));
vi.mock('@alga-psa/tags/context', () => ({ useTags: () => ({ tags: [] }) }));
vi.mock('@alga-psa/tags/components', () => ({ TagManager: () => null }));
vi.mock('@alga-psa/tags/actions', () => ({ isTagActionError: () => false }));
vi.mock('@alga-psa/teams/actions', () => ({ isTeamActionError: () => false }));
vi.mock('@alga-psa/user-composition/actions', () => ({
  getCurrentUser: vi.fn(async () => null),
  searchUsersForMentions: vi.fn(async () => []),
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
vi.mock('../../templates/useTicketTemplatePermissions', () => ({
  useTicketTemplatePermissions: () => ({ read: false, create: false, loaded: true }),
}));
vi.mock('../../cannedResponses/useCannedResponseSnippets', () => ({
  useCannedResponseSnippets: () => undefined,
}));
vi.mock('../../../actions/comment-actions/commentReactionActions', () => ({
  getCommentsReactionsBatch: vi.fn(async () => ({ reactions: {}, userNames: {} })),
  toggleCommentReaction: vi.fn(),
}));
vi.mock('../TicketInfo', () => ({ default: () => null }));
vi.mock('../TicketProperties', () => ({ default: () => null }));
vi.mock('../TicketActivityTimeline', () => ({ TicketActivityTimeline: () => null }));
vi.mock('../TicketDocumentsSection', () => ({ default: () => null }));
vi.mock('../TicketEmailNotifications', () => ({ default: () => null }));
vi.mock('../TicketOriginBadge', () => ({ default: () => null }));
vi.mock('../TicketNavigation', () => ({ default: () => null }));
vi.mock('../bento/BentoHero', () => ({ BentoHero: () => null }));

const ticket = {
  ticket_id: 'ticket-1',
  ticket_number: 'T-001',
  title: 'Test ticket',
  tenant: 'tenant-1',
  board_id: 'board-1',
  status_id: 'status-open',
  url: null,
  client_id: null,
  contact_name_id: null,
  category_id: null,
  subcategory_id: null,
  entered_by: 'user-1',
  updated_by: null,
  closed_by: null,
  assigned_to: null,
  entered_at: '2026-11-09T00:00:00Z',
  updated_at: '2026-11-09T00:00:00Z',
  closed_at: null,
  attributes: null,
} satisfies ITicket;
const board = { board_id: 'board-1', board_name: 'Board' };
const paragraph = (content: string): PartialBlock[] => [{ type: 'paragraph', content }];
type DiscardAttachments = NonNullable<Parameters<typeof useRichTextUploadSession>[0]['discardCommentAttachmentDraftsAction']>;

function setup(layout: 'entry' | 'grid' = 'entry', initialComment?: IComment, multipleAudiences = false, options: {
  native?: boolean;
  oldestFirst?: boolean;
  platform?: 'mac' | 'other';
  withHandle?: boolean;
} = {}) {
  const writeComment = vi.fn<NonNullable<React.ComponentProps<typeof TicketDetails>['onAddComment']>>(async () => true);
  let savedComment = initialComment;
  const updateComment = vi.fn(async (_commentId: string, changes: Partial<IComment>) => {
    savedComment = { ...savedComment!, ...changes };
  });
  const updateTicket = vi.fn(async () => {});
  const onSaved = vi.fn<() => unknown>();
  const checkTicketClosure = vi.fn(async () => ({ wouldClose: true, allowed: true, failures: [], canOverride: false }));
  const writeReply = vi.fn<typeof nativeTicketDataSource.comments.createComment>(async () => 'saved-reply');
  const discardAttachments = vi.fn<DiscardAttachments>(
    async ({ documentIds }) => ({ deletedDocumentIds: documentIds, failures: [] }),
  );
  const onComposerCancel = vi.fn();
  const uploadAttachment = vi.fn(async () => ({
    success: true,
    document: { document_id: 'attachment-document', file_id: 'attachment-file', document_name: 'original.txt' },
  }));
  const dataSource = composeTicketDataSource(nativeTicketDataSource, {
    conversation: { audiences: options.native ? undefined : multipleAudiences ? ['requester', 'organization_private'] : ['requester'] },
    screen: { onComposerCancel },
    capabilities: {
      checklist: false, externalLinks: false, documents: false, credentials: false,
      timeEntry: false, billing: false, scheduling: false, sla: false, materials: false,
    },
    comments: {
      findCommentsByTicketId: vi.fn(async () => initialComment ? [initialComment] : []),
      findCommentById: vi.fn(async () => savedComment ?? null),
      updateComment,
      createComment: writeReply,
      // Exercise per-document failures supported by the upload session. The native action infers an empty failure list.
      discardCommentAttachmentDrafts: discardAttachments as unknown as typeof nativeTicketDataSource.comments.discardCommentAttachmentDrafts,
    },
    viewer: {
      getCurrentUserPermissions: vi.fn(async () => []),
      getTicketingDisplaySettings: vi.fn(async () => ({})),
    },
    resources: { getTeams: vi.fn(async () => []) },
    tags: { findTagsByEntityId: vi.fn(async () => []) },
    activity: { getTicketTimelineEntries: vi.fn(async () => []) },
    tiles: { getTicketInteractions: vi.fn(async () => []) },
    closeRules: { checkTicketClosure },
    bundles: {
      previewBundleStatusPropagationAction: vi.fn(async () => ({
        mode: 'sync_updates' as const,
        masterTicketId: 'ticket-1',
        newStatusId: 'status-closed',
        crossesBoundary: null,
        affectedChildren: [],
        unaffectedChildren: [],
      })),
    },
  });
  const readOnlySource = composeTicketDataSource(dataSource, { screen: { readOnly: true } });
  const dismissRegistry = { current: null as ReturnType<typeof useDismissGuard>['registry'] | null };
  function DismissGuardHarness({ children }: { children: React.ReactNode }) {
    const { registry } = useDismissGuard({ id: 'ticket-test-drawer', isOpen: true, onClose: vi.fn() });
    dismissRegistry.current = registry;
    return <DismissGuardProvider value={registry}>{children}</DismissGuardProvider>;
  }
  const renderScreen = (readOnly: boolean) => {
    const screenView = (
      <KeyboardShortcutsProvider platform={options.platform ?? 'other'}>
        <TicketDataSourceProvider dataSource={readOnly ? readOnlySource : dataSource}>
          <TicketDetails
            bootstrap={layout === 'entry' ? entryLayoutBootstrap : {
              ...entryLayoutBootstrap,
              layoutPreference: { layout, timelineOrder: options.oldestFirst ? 'asc' : 'desc' },
            }}
            initialTicket={ticket}
            initialBoard={board}
            initialComments={initialComment ? [initialComment] : []}
            statusOptions={[{ value: 'status-closed', label: 'Closed', is_closed: true, board_id: 'board-1' }]}
            onAddComment={writeComment}
            onTicketUpdate={updateTicket}
            onSaved={onSaved}
            uploadTicketAttachmentAction={uploadAttachment}
          />
        </TicketDataSourceProvider>
      </KeyboardShortcutsProvider>
    );
    return multipleAudiences ? (
      <FeatureFlagBootstrapProvider initialFeatureFlags={{ 'capability:co-managed': true }}>
        <UnsavedChangesProvider><DismissGuardHarness>{screenView}</DismissGuardHarness></UnsavedChangesProvider>
      </FeatureFlagBootstrapProvider>
    ) : options.native ? <UnsavedChangesProvider><DismissGuardHarness>{screenView}</DismissGuardHarness></UnsavedChangesProvider> : screenView;
  };
  handleEnabled.current = options.withHandle ?? true;
  const view = render(renderScreen(false));
  const prefix = layout === 'entry' ? 'ticket-details-conversation' : 'ticket-details-bento-timeline-tile';
  const control = (suffix: string) => document.getElementById(`${prefix}-${suffix}`)!;
  const editor = () => view.container.querySelector<HTMLElement>('.block-note-editor')!;
  return {
    writeComment,
    writeReply,
    discardAttachments,
    uploadAttachment,
    onComposerCancel,
    updateComment,
    updateTicket,
    onSaved,
    checkTicketClosure,
    control,
    editor,
    unmount: view.unmount,
    setReadOnly: (readOnly: boolean) => view.rerender(renderScreen(readOnly)),
    dismissIsGuarded: () => dismissRegistry.current?.hasDirty(),
    send: () => control(layout === 'entry' ? 'add-comment-btn' : 'composer-send'),
    async open() {
      const openButton = layout === 'entry' ? 'show-comment-editor-btn' : 'add-comment-btn';
      await waitFor(() => expect(control(openButton)).toBeInTheDocument());
      fireEvent.click(control(openButton));
      await waitFor(() => expect(editor()).toBeInTheDocument());
    },
    async prefill(content: PartialBlock[], replace = false, resolution = true) {
      await waitFor(() => expect(composerHandleRef.current).not.toBeNull());
      act(() => {
        expect(composerHandleRef.current!.prefill({ content, audience: 'requester', resolution }, { replace })).toEqual({ ok: true });
      });
      await waitFor(() => expect(editor()).toBeInTheDocument());
    },
    async submit(path: string) {
      expect(control('audience-select')).toHaveValue('requester');
      const closeStatus = control('status-after-posting-select');
      fireEvent.change(closeStatus, { target: { value: 'status-closed' } });
      expect(closeStatus).toHaveValue('status-closed');
      expect(control('add-comment-btn')).toBeEnabled();

      await act(async () => {
        if (path === 'Add Comment') {
          fireEvent.click(control('add-comment-btn'));
        } else {
          expect(fireEvent.keyDown(editor(), { key: 'Enter', code: 'Enter', ctrlKey: true })).toBe(false);
        }
      });
    },
  };
}

beforeEach(() => {
  reportDraft.mockReset();
  vi.stubGlobal('matchMedia', vi.fn(() => ({
    matches: false,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  })));
});
afterEach(() => vi.unstubAllGlobals());

describe.each(['Add Comment', 'Ctrl+Enter'])('TicketDetails Classic prefill via %s', (path) => {
  it.each([
    { label: 'empty text', content: paragraph(''), state: 'closed' },
    { label: 'whitespace', content: paragraph(' \t '), state: 'closed' },
    {
      label: 'a whitespace-only tree', state: 'replacing', content: [{
        type: 'paragraph', content: [], children: paragraph(' \t '),
      }] as PartialBlock[],
    },
    { label: 'empty text', content: paragraph(''), state: 'mounted' },
    { label: 'whitespace', content: paragraph(' \t '), state: 'mounted' },
    { label: 'empty text', content: paragraph(''), state: 'replacing' },
    { label: 'whitespace', content: paragraph(' \t '), state: 'replacing' },
    { label: 'empty array', content: [], state: 'replacing' },
  ])('leaves $label clean and skips writes and closure when $state', async ({ content, state }) => {
    const composer = setup();
    if (state !== 'closed') await composer.open();
    if (state === 'replacing') {
      await composer.prefill(paragraph('Previous nonblank draft'));
      expect(composer.editor()).toHaveTextContent('Previous nonblank draft');
    }

    await composer.prefill(content, state === 'replacing');
    expect(composer.editor().textContent?.trim()).toBe('');
    expect(composerHandleRef.current!.hasContent()).toBe(false);
    await composer.submit(path);

    expect.soft(composer.writeComment).not.toHaveBeenCalled();
    expect.soft(composer.checkTicketClosure).not.toHaveBeenCalled();
    expect.soft(composer.updateTicket).not.toHaveBeenCalled();
    expect(composer.editor()).toBeInTheDocument();
  });

  it.each(['closed', 'mounted'])('submits a valid draft with its audience and closes the ticket when %s', async (state) => {
    const composer = setup();
    if (state === 'mounted') await composer.open();
    await composer.prefill(paragraph('Resolution text'));
    expect(composer.editor()).toHaveTextContent('Resolution text');
    await composer.submit(path);

    expect(composer.writeComment).toHaveBeenCalledExactlyOnceWith(
      JSON.stringify([{ type: 'paragraph', content: [{ type: 'text', text: 'Resolution text', styles: {} }] }]),
      false, true, true, null, undefined, 'requester', closeStatusWrite, undefined,
    );
    expect(composer.checkTicketClosure).toHaveBeenCalledExactlyOnceWith(...closeStatusCheck);
    expect(composer.updateTicket).not.toHaveBeenCalled();
    expect(composer.editor()).toBeNull();
  });

  it('submits an attachment-only draft as meaningful content', async () => {
    const composer = setup();
    await composer.open();
    const content: PartialBlock[] = [{ type: 'file', props: { name: 'notes.txt', url: '/notes.txt' } }];
    await composer.prefill(content);
    expect(composer.editor()).toHaveTextContent('notes.txt');
    expect(composerHandleRef.current!.hasContent()).toBe(true);
    await composer.submit(path);
    expect(composer.writeComment).toHaveBeenCalledExactlyOnceWith(
      JSON.stringify(content), false, true, true, null, undefined, 'requester', closeStatusWrite, undefined,
    );
  });
});

describe.each(['entry', 'grid'] as const)('TicketDetails %s layout nested prefill submission', (layout) => {
  it.each(['closed', 'mounted'])('serializes the edited descendant when the composer starts %s', async (state) => {
    const composer = setup(layout);
    if (state === 'mounted') {
      await composer.open();
      const editor = getEditor()!;
      act(() => { editor.updateBlock(editor.document[0].id, { content: 'Previous draft' }); });
      expect(composer.editor()).toHaveTextContent('Previous draft');
    }

    const content: PartialBlock[] = [{
      id: 'parent',
      type: 'paragraph',
      content: [],
      children: [{ id: 'child', type: 'paragraph', content: 'Original nested text' }],
    }];
    await composer.prefill(content, state === 'mounted', false);
    expect(composer.editor()).toHaveTextContent('Original nested text');
    const editor = getEditor()!;
    act(() => {
      editor.updateBlock('child', { content: 'Edited nested text' });
      editor.insertBlocks([{ id: 'placeholder', type: 'paragraph' }], 'parent', 'after');
    });
    expect(composer.editor()).toHaveTextContent('Edited nested text');
    expect(editor.getBlock('placeholder')).toBeDefined();

    expect(composer.send()).toBeEnabled();
    await act(async () => { fireEvent.click(composer.send()); });
    expect(composer.writeComment).toHaveBeenCalledExactlyOnceWith(
      expect.any(String), false, false, false, null, undefined, 'requester', undefined, undefined,
    );
    expect(JSON.parse(composer.writeComment.mock.calls[0][0])).toEqual([
      expect.objectContaining({
        id: 'parent',
        content: [],
        children: [expect.objectContaining({
          id: 'child',
          content: [{ type: 'text', text: 'Edited nested text', styles: {} }],
        })],
      }),
    ]);
    expect(composer.updateTicket).not.toHaveBeenCalled();
  });
});

const closeStatusWrite = {
  statusId: 'status-closed',
  propagateToChildren: undefined,
};
const closeStatusCheck = ['ticket-1', 'status-closed', null, { resolutionComment: true }] as const;

const inlineText = (text: string) => [{ type: 'text', text, styles: {} }];

describe.each(['entry', 'grid'] as const)('TicketDetails %s native prefill destinations', (layout) => {
  it.each(['organization_private', 'shared_it'] as const)('refuses %s for closed and open public composers', async (audience) => {
    const composer = setup(layout, undefined, false, { native: true });
    await waitFor(() => expect(composerHandleRef.current).not.toBeNull());
    const handle = composerHandleRef.current!;
    const replacement = { content: paragraph('Private replacement'), audience, resolution: true };
    const tryPrefill = (replace = false) => {
      act(() => { expect.soft(handle.prefill(replacement, { replace })).toEqual({ ok: false, reason: 'unavailable-audience' }); });
    };
    tryPrefill();
    expect.soft(handle.isOpen()).toBe(false);
    expect.soft(reportDraft).not.toHaveBeenCalled();
    expect.soft(composer.editor()).toBeNull();
    await act(async () => {
      fireEvent.keyDown(document.body, { key: 'Enter', code: 'Enter', ctrlKey: true });
    });
    expect.soft(composer.writeComment).not.toHaveBeenCalled();

    if (!handle.isOpen()) await composer.open();
    else await waitFor(() => expect(composer.editor()).toBeInTheDocument());
    const editor = getEditor()!;
    act(() => { editor.updateBlock(editor.document[0].id, { content: 'Original public draft' }); });
    const original = structuredClone(editor.document);
    const callbackCount = reportDraft.mock.calls.length;
    tryPrefill(true);
    expect.soft(editor.document).toEqual(original);
    expect.soft(reportDraft).toHaveBeenCalledTimes(callbackCount);
    expect.soft(composer.control(layout === 'entry' ? 'resolution-toggle' : 'composer-resolution-toggle')).not.toBeChecked();
    expect.soft(composer.dismissIsGuarded()).toBe(true);
    await act(async () => { fireEvent.click(composer.send()); });
    expect(composer.writeComment).toHaveBeenCalledExactlyOnceWith(
      expect.stringContaining('Original public draft'), false, false, false, null, undefined, undefined, undefined, undefined,
    );
    expect(handle.isOpen()).toBe(false);
    expect(composer.dismissIsGuarded()).toBe(false);
  });
});

const submitShortcuts = [
  { key: 'Enter', code: 'Enter', ctrlKey: true },
  { key: 's', code: 'KeyS', ctrlKey: true },
  { key: 'Enter', code: 'Enter', metaKey: true },
  { key: 's', code: 'KeyS', metaKey: true },
];

describe.each(['entry', 'grid'] as const)('TicketDetails %s visibility-only prefill', (layout) => {
  it.each((['mac', 'other'] as const).flatMap((platform) => [false, true].map((dirty) => ({ platform, dirty }))))(
    'refuses an internal prefill over Requester on $platform (dirty: $dirty)', async ({ platform, dirty }) => {
      const composer = setup(layout, undefined, true, { platform });
      await composer.open();
      const audience = composer.control(layout === 'entry' ? 'audience-select' : 'composer-audience');
      fireEvent.change(audience, { target: { value: 'requester' } });
      const editor = getEditor()!;
      if (dirty) act(() => { editor.updateBlock(editor.document[0].id, { content: 'Original Requester draft' }); });
      const original = structuredClone(editor.document);
      const previousContent = reportDraft.mock.lastCall;
      const handle = composerHandleRef.current!;
      act(() => {
        expect.soft(handle.prefill({
          content: paragraph('Internal-only material'), visibility: 'internal', resolution: true,
        }, { replace: dirty })).toEqual({ ok: false, reason: 'unavailable-audience' });
      });
      expect.soft(editor.document).toEqual(original);
      expect.soft(reportDraft.mock.lastCall).toBe(previousContent);
      expect.soft(audience).toHaveValue('requester');
      expect.soft(handle.hasContent()).toBe(dirty);
      expect.soft(composer.dismissIsGuarded()).toBe(dirty);
      expect.soft(composer.control(layout === 'entry' ? 'resolution-toggle' : 'composer-resolution-toggle')).not.toBeChecked();

      // Keep the draft mounted to check every submission path against the same refusal.
      composer.writeComment.mockResolvedValue(false);
      await act(async () => { fireEvent.click(composer.send()); });
      for (const shortcut of submitShortcuts.filter((shortcut) => Boolean(shortcut.metaKey) === (platform === 'mac'))) {
        await act(async () => { fireEvent.keyDown(composer.editor(), shortcut); });
      }
      expect.soft(composer.writeComment).toHaveBeenCalledTimes(dirty ? 3 : 0);
      for (const write of composer.writeComment.mock.calls) {
        expect.soft(write[0]).toContain('Original Requester draft');
        expect.soft(write[0]).not.toContain('Internal-only material');
        expect.soft(write.slice(1, 3)).toEqual([false, false]);
        expect.soft(write[6]).toBe('requester');
      }
      composer.writeComment.mockClear().mockResolvedValue(true);
      await composer.prefill(paragraph('Explicit Requester draft'), dirty, false);
      await act(async () => { fireEvent.click(composer.send()); });
      expect(composer.writeComment).toHaveBeenCalledExactlyOnceWith(
        expect.stringContaining('Explicit Requester draft'), false, false, false, null, undefined, 'requester', undefined, undefined,
      );
    },
  );

  it('requires an internal destination through submission for an accepted internal prefill', async () => {
    const composer = setup(layout, undefined, true);
    await composer.open();
    const handle = composerHandleRef.current!;
    const internal = { content: paragraph('Private material'), visibility: 'internal' } as const;
    act(() => { expect(handle.prefill(internal)).toEqual({ ok: true }); });
    const audience = composer.control(layout === 'entry' ? 'audience-select' : 'composer-audience');
    expect(audience).toHaveValue('organization_private');
    fireEvent.change(audience, { target: { value: 'requester' } });
    await act(async () => {
      fireEvent.click(composer.send());
      fireEvent.keyDown(composer.editor(), submitShortcuts[0]);
      fireEvent.keyDown(composer.editor(), submitShortcuts[1]);
    });
    expect.soft(composer.writeComment).not.toHaveBeenCalled();
    expect.soft(composer.editor()).toHaveTextContent('Private material');
    if (!handle.isOpen()) return;
    fireEvent.change(audience, { target: { value: 'organization_private' } });
    await act(async () => { fireEvent.click(composer.send()); });
    expect(composer.writeComment).toHaveBeenCalledExactlyOnceWith(
      expect.stringContaining('Private material'), true, false, false, null, undefined, 'organization_private', undefined, undefined,
    );
  });
});

function defer<T>() {
  let resolve!: (result: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((succeed, fail) => { resolve = succeed; reject = fail; });
  return { promise, resolve, reject };
}

describe.each(['entry', 'grid'] as const)('TicketDetails %s attachment upload', (layout) => {
  it.each(['typed', 'blank', 'rejection', 'overlap', 'paste'] as const)('protects the private %s draft throughout upload', async (scenario) => {
    const composer = setup(layout, undefined, true);
    await composer.open();
    const editor = getEditor()!;
    if (scenario === 'typed') act(() => { editor.updateBlock(editor.document[0].id, { content: 'Private notes' }); });
    const original = structuredClone(editor.document);
    const previousContent = reportDraft.mock.lastCall;
    const handle = composerHandleRef.current!;
    const audience = composer.control(layout === 'entry' ? 'audience-select' : 'composer-audience');
    expect(audience).toHaveValue('organization_private');
    expect(handle.hasContent()).toBe(scenario === 'typed');
    const upload = defer<Awaited<ReturnType<typeof composer.uploadAttachment>>>();
    composer.uploadAttachment.mockReturnValueOnce(upload.promise);
    const input = composer.control(layout === 'entry' ? 'editor-attachment-input' : 'composer-editor-attachment-input');
    const chooseFile = (name: string) => fireEvent.change(input, {
      target: { files: [new File(['private'], name, { type: 'text/plain' })] },
    });
    const replacement = { content: paragraph('New Requester draft'), audience: 'requester' } as const;
    const replace = () => handle.prefill(replacement, { replace: true });
    const atBlockNoteUploadEnd = vi.fn(() => replace());
    act(() => {
      if (scenario === 'paste') {
        editor.onUploadEnd(atBlockNoteUploadEnd);
        vi.stubGlobal('ClipboardEvent', Event);
        const file = new File(['private'], 'original.txt', { type: 'text/plain' });
        fireEvent.paste(composer.editor(), {
          clipboardData: { types: ['Files'], getData: () => '', items: [{ type: file.type, getAsFile: () => file }] },
        });
      } else {
        chooseFile('original.txt');
      }
      expect.soft(handle.prefill(replacement)).toEqual({ ok: false, reason: 'uploading' });
      expect.soft(replace()).toEqual({ ok: false, reason: 'uploading' });
    });
    expect.soft(composer.uploadAttachment).toHaveBeenCalledTimes(1);
    if (scenario !== 'paste') {
      expect.soft(editor.document).toEqual(original);
      expect.soft(reportDraft.mock.lastCall).toBe(previousContent);
    }
    expect.soft(audience).toHaveValue('organization_private');

    const uploaded = (id: string) => ({
      success: true, document: { document_id: id, file_id: id, document_name: `${id}.txt` },
    });
    const overlapping = defer<Awaited<ReturnType<typeof composer.uploadAttachment>>>();
    if (scenario === 'overlap') {
      composer.uploadAttachment.mockReturnValueOnce(overlapping.promise);
      act(() => { chooseFile('second.txt'); });
    }
    if (scenario === 'rejection') {
      await act(async () => { upload.reject(new Error('Deferred upload failed')); });
      expect.soft(editor.document).toEqual(original);
      expect.soft(audience).toHaveValue('organization_private');
      await act(async () => { chooseFile('retry.txt'); });
      expect.soft(editor.document).toEqual(expect.arrayContaining([expect.objectContaining({ type: 'file' })]));
    } else {
      const duringInsertion = vi.fn(() => replace());
      reportDraft.mockImplementationOnce(duringInsertion);
      await act(async () => { upload.resolve(uploaded('private-file')); });
      expect.soft(duringInsertion).toHaveReturnedWith({ ok: false, reason: 'uploading' });
      if (scenario === 'paste') {
        expect(atBlockNoteUploadEnd).toHaveReturnedWith({ ok: false, reason: 'uploading' });
        await act(async () => { await new Promise<void>((resolve) => setTimeout(resolve, 0)); });
      }
      expect.soft(editor.document).toEqual(expect.arrayContaining([expect.objectContaining({
        type: 'file', props: expect.objectContaining({ url: '/api/documents/download/private-file' }),
      })]));
      if (scenario === 'overlap') {
        act(() => { expect.soft(replace()).toEqual({ ok: false, reason: 'uploading' }); });
        await act(async () => { overlapping.resolve(uploaded('second-private-file')); });
      }
    }
    expect.soft(composer.writeComment).not.toHaveBeenCalled();

    if (scenario === 'typed') {
      await act(async () => { fireEvent.click(composer.send()); });
      expect(composer.writeComment).toHaveBeenCalledExactlyOnceWith(
        expect.stringContaining('/api/documents/download/private-file'), true, false, false, null, undefined, 'organization_private', undefined, undefined,
      );
      await composer.prefill(replacement.content, false, false);
    } else {
      act(() => { expect(replace()).toEqual({ ok: true }); });
    }
    expect(getEditor()!.document.every((block) => block.type === 'paragraph')).toBe(true);
    expect(composer.editor()).toHaveTextContent('New Requester draft');
    expect(reportDraft).toHaveBeenLastCalledWith([{ type: 'paragraph', content: inlineText('New Requester draft') }]);
    expect(composer.control(layout === 'entry' ? 'audience-select' : 'composer-audience')).toHaveValue('requester');
    await act(async () => { fireEvent.click(composer.send()); });
    expect(composer.writeComment).toHaveBeenLastCalledWith(
      JSON.stringify([{ type: 'paragraph', content: inlineText('New Requester draft') }]),
      false, false, false, null, undefined, 'requester', undefined, undefined,
    );
    expect(composer.writeComment).toHaveBeenCalledTimes(scenario === 'typed' ? 2 : 1);
  });
});

describe.each(['entry', 'grid'] as const)('TicketDetails %s attachment discard', (layout) => {
  it.each(['success', 'failure', 'rejection'] as const)('keeps draft ownership through cleanup %s', async (outcome) => {
    const composer = setup(layout, undefined, true);
    await composer.prefill(paragraph('Original attached draft'), false, false);
    const handle = composerHandleRef.current!;
    const attachment = new File(['original'], 'original.txt', { type: 'text/plain' });
    await act(async () => {
      fireEvent.change(composer.control(layout === 'entry' ? 'editor-attachment-input' : 'composer-editor-attachment-input'), {
        target: { files: [attachment] },
      });
    });
    const editor = getEditor()!;
    expect(editor.document.some((block) => block.type === 'file')).toBe(true);
    const original = structuredClone(editor.document);
    let finish!: (value: Awaited<ReturnType<typeof composer.discardAttachments>>) => void;
    let reject!: (error: Error) => void;
    composer.discardAttachments.mockReturnValueOnce(new Promise((resolve, rejectCleanup) => {
      finish = resolve;
      reject = rejectCleanup;
    }));
    const replacement = { content: paragraph('New private draft'), audience: 'organization_private' } as const;
    const replace = () => handle.prefill(replacement, { replace: true });
    const reentrant = vi.fn(() => replace());
    composer.onComposerCancel.mockImplementationOnce(reentrant);
    const cancel = composer.control(layout === 'entry' ? 'cancel-comment-btn' : 'composer-cancel');
    const audience = composer.control(layout === 'entry' ? 'audience-select' : 'composer-audience');
    await act(async () => {
      fireEvent.click(cancel);
      expect.soft(replace()).toEqual({ ok: false, reason: 'discarding' });
    });
    expect(composer.discardAttachments).toHaveBeenCalledExactlyOnceWith({
      ticketId: 'ticket-1', documentIds: ['attachment-document'],
    });
    const callbackCount = reportDraft.mock.calls.length;
    await act(async () => {
      expect.soft(replace()).toEqual({ ok: false, reason: 'discarding' });
      fireEvent.keyDown(composer.editor(), { key: 's', code: 'KeyS', ctrlKey: true });
    });
    expect.soft(reportDraft).toHaveBeenCalledTimes(callbackCount);
    expect.soft(composer.writeComment).not.toHaveBeenCalled();
    expect.soft(editor.document).toEqual(original);
    expect.soft(composer.dismissIsGuarded()).toBe(true);
    expect.soft(audience).toHaveValue('requester');
    await act(async () => {
      if (outcome === 'rejection') reject(new Error('Deferred cleanup rejected'));
      else finish(outcome === 'success'
        ? { deletedDocumentIds: ['attachment-document'], failures: [] }
        : { deletedDocumentIds: [], failures: [{ documentId: 'attachment-document', reason: 'Cleanup unavailable' }] });
    });

    if (outcome === 'success') {
      expect.soft(reentrant).toHaveReturnedWith({ ok: false, reason: 'discarding' });
      expect.soft(handle.isOpen()).toBe(false);
      expect.soft(handle.hasContent()).toBe(false);
      expect.soft(composer.editor()).toBeNull();
      expect.soft(composer.dismissIsGuarded()).toBe(false);
      act(() => { expect(handle.prefill(replacement)).toEqual({ ok: true }); });
      await waitFor(() => expect(composer.editor()).toHaveTextContent('New private draft'));
      await act(async () => { fireEvent.click(composer.send()); });
      expect(composer.writeComment).toHaveBeenCalledExactlyOnceWith(
        expect.stringContaining('New private draft'), true, false, false, null, undefined, 'organization_private', undefined, undefined,
      );
    } else {
      expect.soft(composer.onComposerCancel).not.toHaveBeenCalled();
      expect.soft(handle.isOpen()).toBe(true);
      expect.soft(handle.hasContent()).toBe(true);
      expect.soft(composer.dismissIsGuarded()).toBe(true);
      expect.soft(editor.document).toEqual(original);
      expect.soft(audience).toHaveValue('requester');
      act(() => { editor.updateBlock(editor.document[0].id, { content: 'Edited after failed discard' }); });
      expect(composer.editor()).toHaveTextContent('Edited after failed discard');
      await act(async () => { fireEvent.click(composer.send()); });
      expect(composer.writeComment).toHaveBeenCalledExactlyOnceWith(
        expect.stringContaining('Edited after failed discard'), false, false, false, null, undefined, 'requester', undefined, undefined,
      );
    }
    expect(composer.checkTicketClosure).not.toHaveBeenCalled();
    expect(handle.isOpen()).toBe(false);
    expect(composer.dismissIsGuarded()).toBe(false);
  });
});

const replyRoot: IComment = {
  tenant: ticket.tenant, ticket_id: ticket.ticket_id, comment_id: 'reply-root',
  user_id: 'user-1', author_type: 'internal', created_at: ticket.entered_at,
  note: JSON.stringify([{ type: 'paragraph', content: inlineText('Original reply target') }]),
  is_internal: false, is_resolution: false, audience: 'requester',
};

async function openReply(composer: ReturnType<typeof setup>, content: string) {
  await waitFor(() => {
    expect(document.getElementById('reply-comment-reply-root-button')).toBeInTheDocument();
  });
  fireEvent.click(document.getElementById('reply-comment-reply-root-button')!);
  const replyEditor = await within(composer.control('reply-reply-root')).findByRole('textbox');
  pasteText(replyEditor, content);
  expect(replyEditor).toHaveTextContent(content);
  return replyEditor;
}

function pasteText(editor: HTMLElement, content: string) {
  vi.stubGlobal('ClipboardEvent', Event);
  fireEvent.paste(editor, {
    clipboardData: { types: ['text/plain'], getData: (type: string) => type === 'text/plain' ? content : '' },
  });
}

function installRangeGeometry() {
  // BlockNote measures the selection when focus moves between editors. JSDOM has no range geometry.
  if (typeof Range.prototype.getClientRects === 'function') return;
  Object.defineProperties(Range.prototype, {
    getClientRects: { configurable: true, value: () => [] },
    getBoundingClientRect: { configurable: true, value: () => new DOMRect() },
  });
  onTestFinished(() => {
    Reflect.deleteProperty(Range.prototype, 'getClientRects');
    Reflect.deleteProperty(Range.prototype, 'getBoundingClientRect');
  });
}

describe.each(['entry', 'grid'] as const)('TicketDetails %s top composer Reply ownership', (layout) => {
  beforeEach(installRangeGeometry);

  it.each(submitShortcuts.flatMap((shortcut) => [false, true].map((replyFirst) => ({ shortcut, replyFirst }))))(
    'keeps Reply and top composer separate for $shortcut (Reply first: $replyFirst)',
    async ({ shortcut, replyFirst }) => {
      const platform = shortcut.metaKey ? 'mac' : 'other';
      const composer = setup(layout, replyRoot, true, { platform });
      const topAudience = replyFirst ? 'organization_private' : 'requester';
      const topDraft = 'Top-level draft';
      const replyDraft = 'Reply to the seeded root';
      let replyEditor = replyFirst ? await openReply(composer, replyDraft) : null;
      await composer.open();
      act(() => {
        expect(composerHandleRef.current!.prefill({
          content: paragraph(topDraft), audience: topAudience,
        })).toEqual({ ok: true });
      });
      const mainEditor = within(composer.control('composer-top')).getByRole('textbox');
      replyEditor ??= await openReply(composer, replyDraft);

      act(() => { replyEditor.focus(); });
      expect(replyEditor).toHaveFocus();
      await act(async () => { fireEvent.keyDown(replyEditor, shortcut); });
      expect.soft(composer.writeComment).not.toHaveBeenCalled();
      expect.soft(composer.writeReply).not.toHaveBeenCalled();
      expect.soft(mainEditor).toBeInTheDocument();
      expect.soft(mainEditor).toHaveTextContent(topDraft);
      expect.soft(replyEditor).toHaveTextContent(replyDraft);
      const audience = composer.control(layout === 'entry' ? 'audience-select' : 'composer-audience');
      expect.soft(audience).toHaveValue(topAudience);
      expect.soft(composer.dismissIsGuarded()).toBe(true);

      if (mainEditor.isConnected) {
        act(() => { mainEditor.focus(); });
        expect(mainEditor).toHaveFocus();
        await act(async () => { fireEvent.keyDown(mainEditor, shortcut); });
      }
      expect(composer.writeComment).toHaveBeenCalledExactlyOnceWith(
        JSON.stringify([{ type: 'paragraph', content: inlineText(topDraft) }]),
        topAudience === 'organization_private', false, false, null, undefined, topAudience, undefined, undefined,
      );
      expect(composer.control('composer-top')).toBeNull();
      expect(replyEditor).toHaveTextContent(replyDraft);
      expect(composer.dismissIsGuarded()).toBe(true);
      expect(composer.writeReply).not.toHaveBeenCalled();

      await act(async () => { fireEvent.click(composer.control('reply-reply-root-submit')); });
      expect(composer.writeReply).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        note: expect.stringContaining(replyDraft), parent_comment_id: replyRoot.comment_id, is_internal: false,
      }), undefined);
      expect(composer.writeComment).toHaveBeenCalledTimes(1);
      expect(composer.control('reply-reply-root')).toBeNull();
      expect(composer.dismissIsGuarded()).toBe(false);
    },
  );
});

describe('TicketDetails ordinary Grid shortcut parity', () => {
  beforeEach(installRangeGeometry);

  it.each(submitShortcuts.flatMap((shortcut) =>
    ['Reply opened first', 'draft opened first', 'Details shown'].map((context) => ({ shortcut, context })),
  ))('matches pinned main for $shortcut with $context and no handle', async ({ shortcut, context }) => {
    const composer = setup('grid', replyRoot, true, { platform: shortcut.metaKey ? 'mac' : 'other', withHandle: false });
    const topDraft = 'Ordinary Requester text';
    let target = context === 'Reply opened first' ? await openReply(composer, 'Separate reply') : null;
    await composer.open();
    const top = within(composer.control('composer-top')).getByRole('textbox');
    fireEvent.change(composer.control('composer-audience'), { target: { value: 'requester' } });
    pasteText(top, topDraft);
    if (context === 'Details shown') {
      fireEvent.click(screen.getByRole('button', { name: 'Details' }));
    } else {
      target ??= await openReply(composer, 'Separate reply');
      act(() => { target?.focus(); });
      expect(target).toHaveFocus();
    }
    expect(composerHandleRef.current).toBeNull();
    await act(async () => { fireEvent.keyDown(target ?? document.body, shortcut); });
    expect(composer.writeComment).toHaveBeenCalledExactlyOnceWith(
      expect.stringContaining(topDraft), false, false, false, null, undefined, 'requester', undefined, undefined,
    );
    expect(composer.writeReply).not.toHaveBeenCalled();
    if (target) expect(target).toHaveTextContent('Separate reply');
  });

  it.each(['unused', 'refused', 'submitted', 'discarded'] as const)(
    'keeps the ordinary shortcut after a %s prefill handle', async (state) => {
      const composer = setup('grid', replyRoot, true);
      await composer.open();
      if (state === 'submitted' || state === 'discarded') {
        await composer.prefill(paragraph('Prior prefilled draft'), false, false);
        await act(async () => { fireEvent.click(state === 'submitted' ? composer.send() : composer.control('composer-cancel')); });
        await composer.open();
      }
      const top = within(composer.control('composer-top')).getByRole('textbox');
      pasteText(top, 'Ordinary Grid draft');
      if (state === 'refused') {
        expect(composerHandleRef.current!.prefill({ content: paragraph('Refused draft') })).toEqual({ ok: false, reason: 'dirty' });
      }
      composer.writeComment.mockClear();
      const reply = await openReply(composer, 'Separate reply');
      await act(async () => { fireEvent.keyDown(reply, submitShortcuts[0]); });
      expect(composer.writeComment).toHaveBeenCalledTimes(1);
      expect(composer.writeComment.mock.calls[0][0]).toContain('Ordinary Grid draft');
      expect(composer.writeReply).not.toHaveBeenCalled();
    },
  );
});

describe.each(['mac', 'other'] as const)('TicketDetails Grid oldest first on %s', (platform) => {
  it.each(['after cancellation', 'with a draft'] as const)('keeps Reply usable %s', async (scenario) => {
    const composer = setup('grid', replyRoot, true, { oldestFirst: true, platform });
    await waitFor(() => expect(composer.control('composer-dock-trigger')).toBeInTheDocument());
    fireEvent.click(composer.control('composer-dock-trigger'));
    await composer.prefill(paragraph('Bottom top-level draft'), false, false);
    const handle = composerHandleRef.current!;
    if (scenario === 'after cancellation') {
      await act(async () => { fireEvent.click(composer.control('composer-cancel')); });
      expect(handle.isOpen()).toBe(false);
    }
    const replyEditor = await openReply(composer, 'Distinct reply text');
    if (scenario === 'after cancellation') {
      act(() => {
        expect.soft(handle.prefill({ content: paragraph('Unauthorized hidden draft'), audience: 'requester' }))
          .toEqual({ ok: false, reason: 'unavailable-editor' });
      });
      expect.soft(handle.isOpen()).toBe(false);
    }
    expect(composer.control('composer-editor')).toBeNull();
    const modifier = platform === 'mac' ? { metaKey: true } : { ctrlKey: true };
    for (const key of [{ key: 'Enter', code: 'Enter' }, { key: 's', code: 'KeyS' }]) {
      await act(async () => { fireEvent.keyDown(replyEditor, { ...key, ...modifier }); });
      expect.soft(composer.writeComment).not.toHaveBeenCalled();
      expect.soft(composer.writeReply).not.toHaveBeenCalled();
      expect.soft(replyEditor).toHaveTextContent('Distinct reply text');
    }
    await act(async () => { fireEvent.click(composer.control('reply-reply-root-submit')); });
    expect(composer.writeReply).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      note: expect.stringContaining('Distinct reply text'), parent_comment_id: 'reply-root', is_internal: false,
    }), undefined);
    expect(composer.control('reply-reply-root')).toBeNull();
    if (scenario === 'with a draft') {
      await waitFor(() => expect(composer.editor()).toHaveTextContent('Bottom top-level draft'));
      expect(composer.dismissIsGuarded()).toBe(true);
      await act(async () => { fireEvent.click(composer.send()); });
      expect(composer.writeComment).toHaveBeenCalledExactlyOnceWith(
        expect.stringContaining('Bottom top-level draft'), false, false, false, null, undefined, 'requester', undefined, undefined,
      );
    } else {
      await composer.prefill(paragraph('Fresh top-level draft'), false, false);
      expect(composer.control('composer-top')).toContainElement(composer.editor());
      expect(composer.writeComment).not.toHaveBeenCalled();
    }
  });
});

it('retains the Grid draft while the narrow board shows Details', async () => {
  const composer = setup('grid', undefined, true);
  await composer.prefill(paragraph('Visible conversation draft'), false, false);
  const handle = composerHandleRef.current!;
  fireEvent.click(screen.getByRole('button', { name: 'Details' }));
  expect(composer.editor()).toBeInTheDocument();
  const replacement = { content: paragraph('Hidden replacement'), audience: 'requester' } as const;
  act(() => {
    expect(handle.prefill(replacement, { replace: true })).toEqual({ ok: false, reason: 'unavailable-editor' });
  });
  await act(async () => {
    fireEvent.click(composer.send());
    fireEvent.keyDown(document.body, { key: 'Enter', code: 'Enter', ctrlKey: true });
    fireEvent.keyDown(document.body, { key: 's', code: 'KeyS', ctrlKey: true });
  });
  expect(composer.writeComment).not.toHaveBeenCalled();
  expect(composer.dismissIsGuarded()).toBe(true);
  fireEvent.click(screen.getByRole('button', { name: 'Conversation' }));
  expect(composer.editor()).toHaveTextContent('Visible conversation draft');
  await act(async () => { fireEvent.click(composer.send()); });
  expect(composer.writeComment).toHaveBeenCalledExactlyOnceWith(
    expect.stringContaining('Visible conversation draft'), false, false, false, null, undefined, 'requester', undefined, undefined,
  );
});

describe.each([
  { layout: 'entry', button: 'Add Comment' },
  { layout: 'grid', button: 'Send' },
] as const)('TicketDetails $layout prefilled draft continuity', ({ layout, button }) => {
  const draftA = { content: paragraph('Draft A'), audience: 'requester' } as const;
  const draftB = { content: paragraph('Draft B'), audience: 'organization_private', resolution: true } as const;
  const draftC = '  Edited draft C  ';
  const scenarios = [
    { initial: 'closed', path: button },
    { initial: 'closed', path: 'Ctrl+Enter' },
    { initial: 'mounted', path: button },
    { initial: 'mounted', path: 'Ctrl+Enter' },
  ];

  it.each(scenarios)('remounts the latest $initial draft and submits via $path', async ({ initial, path }) => {
    const composer = setup(layout, undefined, true);
    if (initial === 'mounted') await composer.open();
    await waitFor(() => expect(composerHandleRef.current).not.toBeNull());
    const handle = composerHandleRef.current!;
    act(() => { expect(handle.prefill(draftA)).toEqual({ ok: true }); });
    await waitFor(() => expect(composer.editor()?.textContent).toBe('Draft A'));
    const audience = () => composer.control(layout === 'entry' ? 'audience-select' : 'composer-audience');
    const resolution = () => composer.control(layout === 'entry' ? 'resolution-toggle' : 'composer-resolution-toggle');
    const closeStatus = () => composer.control(layout === 'entry' ? 'status-after-posting-select' : 'composer-status-after-posting-select');
    const navigationIsGuarded = () => !window.dispatchEvent(new Event('beforeunload', { cancelable: true }));
    expect(audience()).toHaveValue('requester');
    act(() => { expect(handle.prefill(draftB, { replace: true })).toEqual({ ok: true }); });
    const editor = getEditor()!;
    expect(composer.editor().textContent).toBe('Draft B');
    act(() => { editor.updateBlock(editor.document[0].id, { content: draftC }); });
    fireEvent.change(closeStatus(), { target: { value: 'status-closed' } });
    const displayed = editor.document;
    const expectControlsAndGuards = () => {
      expect(audience()).toHaveValue('organization_private');
      expect(resolution()).toBeChecked();
      expect(closeStatus()).toHaveValue('status-closed');
      expect(handle.hasContent()).toBe(true);
      expect(composer.dismissIsGuarded()).toBe(true);
      expect(navigationIsGuarded()).toBe(true);
    };
    expect(getEditor()).toBe(editor);
    expect(composer.editor().textContent).toBe(draftC);
    expectControlsAndGuards();
    expect(handle.prefill(draftA)).toEqual({ ok: false, reason: 'dirty' });

    composer.setReadOnly(true);
    expect(composer.editor()).toBeNull();
    expect(getEditor()).toBeNull();
    expect(handle.prefill(draftA, { replace: true })).toEqual({ ok: false, reason: 'read-only' });
    expect(composer.dismissIsGuarded()).toBe(true);
    expect(navigationIsGuarded()).toBe(true);
    await act(async () => { fireEvent.keyDown(document.body, { key: 'Enter', code: 'Enter', ctrlKey: true }); });
    expect(composer.writeComment).not.toHaveBeenCalled();
    composer.setReadOnly(false);
    await waitFor(() => expect(composer.editor()).toBeInTheDocument());
    expect(composerHandleRef.current).toBe(handle);
    expect(getEditor()).not.toBe(editor);
    expect(composer.editor().textContent).toBe(draftC);
    expect(getEditor()!.document).toEqual(displayed);
    expectControlsAndGuards();

    expect(composer.send()).toBeEnabled();
    await act(async () => {
      if (path === 'Ctrl+Enter') {
        expect(fireEvent.keyDown(composer.editor(), { key: 'Enter', code: 'Enter', ctrlKey: true })).toBe(false);
      } else {
        fireEvent.click(composer.send());
      }
    });
    expect(composer.writeComment).toHaveBeenCalledExactlyOnceWith(
      JSON.stringify([displayed[0]]), true, true, true, null, undefined, 'organization_private', closeStatusWrite, undefined,
    );
    expect(composer.checkTicketClosure).toHaveBeenCalledExactlyOnceWith(...closeStatusCheck);
    expect(handle.isOpen()).toBe(false);
    expect(handle.hasContent()).toBe(false);
    expect(composer.dismissIsGuarded()).toBe(false);
    expect(navigationIsGuarded()).toBe(false);
    composer.setReadOnly(true);
    composer.setReadOnly(false);
    await composer.open();
    expect(composer.editor().textContent?.trim()).toBe('');
    expect(composer.writeComment).toHaveBeenCalledTimes(1);
  });

  it('discards the remounted draft and starts the next ordinary draft with default controls', async () => {
    const composer = setup(layout, undefined, true);
    await composer.prefill(paragraph('Discard this draft'));
    const handle = composerHandleRef.current!;
    composer.setReadOnly(true);
    expect(composer.editor()).toBeNull();
    composer.setReadOnly(false);
    await waitFor(() => expect(composer.editor()).toHaveTextContent('Discard this draft'));

    const cancel = composer.control(layout === 'entry' ? 'cancel-comment-btn' : 'composer-cancel');
    await act(async () => { fireEvent.click(cancel); });
    expect(handle.isOpen()).toBe(false);
    expect(handle.hasContent()).toBe(false);
    expect(composer.dismissIsGuarded()).toBe(false);
    expect(composer.editor()).toBeNull();
    await composer.open();
    expect(composer.editor().textContent?.trim()).toBe('');
    const audience = composer.control(layout === 'entry' ? 'audience-select' : 'composer-audience');
    expect(audience).toHaveValue('organization_private');
    expect(composer.control(layout === 'entry' ? 'resolution-toggle' : 'composer-resolution-toggle')).not.toBeChecked();
    fireEvent.change(audience, { target: { value: 'requester' } });
    const editor = getEditor()!;
    act(() => { editor.updateBlock(editor.document[0].id, { content: 'New ordinary draft' }); });
    await act(async () => { fireEvent.click(composer.send()); });
    expect(composer.writeComment).toHaveBeenCalledExactlyOnceWith(
      JSON.stringify([editor.document[0]]), false, false, false, null, undefined, 'requester', undefined, undefined,
    );
  });

  it('retains an edited rich draft after a false-result write and retries it after remount', async () => {
    const composer = setup(layout, undefined, true);
    await composer.prefill([{
      id: 'parent', type: 'paragraph', content: 'First line\nSecond line',
      children: [{ id: 'child', type: 'paragraph', content: 'Original nested text' }],
    }, {
      id: 'link', type: 'paragraph',
      content: [{ type: 'link', href: 'https://example.com', content: 'Reference' }],
    }, {
      id: 'table', type: 'table', content: { type: 'tableContent', rows: [{ cells: ['Cell'] }] },
    }], false, false);
    const editor = getEditor()!;
    act(() => { editor.updateBlock('child', { content: 'Edited nested text' }); });
    const displayed = editor.document;
    composer.writeComment.mockResolvedValueOnce(false);
    await act(async () => { fireEvent.click(composer.send()); });
    const expectedContent = [
      expect.objectContaining({ ticketComposerPrefill: true, content: inlineText('First line'), children: [] }),
      expect.objectContaining({
        content: inlineText('Second line'),
        children: [expect.objectContaining({ id: 'child', content: inlineText('Edited nested text') })],
      }),
      ...JSON.parse(JSON.stringify(displayed.filter((block) => block.id === 'link' || block.id === 'table'))),
    ];
    expect(composer.writeComment).toHaveBeenCalledTimes(1);
    const [note, ...flags] = composer.writeComment.mock.calls[0];
    expect(JSON.parse(note)).toEqual(expectedContent);
    expect(flags).toEqual([false, false, false, null, undefined, 'requester', undefined, undefined]);
    expect(composer.dismissIsGuarded()).toBe(true);
    composer.setReadOnly(true);
    expect(composer.editor()).toBeNull();
    composer.setReadOnly(false);
    await waitFor(() => expect(composer.editor()).toHaveTextContent('Edited nested text'));
    expect(getEditor()).not.toBe(editor);
    expect(getEditor()!.document).toEqual(displayed);
    expect(composer.editor().querySelector('[data-id="parent"] p br')).toBeInTheDocument();
    expect(composer.editor().querySelector('a[href="https://example.com"]')).toHaveTextContent('Reference');
    expect(composer.editor().querySelector('td')).toHaveTextContent('Cell');
    await act(async () => { fireEvent.click(composer.send()); });
    expect(composer.writeComment).toHaveBeenCalledTimes(2);
    expect(composer.writeComment).toHaveBeenLastCalledWith(note, ...flags);
    expect(composer.editor()).toBeNull();
    expect(composer.dismissIsGuarded()).toBe(false);
  });
});

describe.each(['entry', 'grid'] as const)('TicketDetails %s composer prefill races', (layout) => {
  const original = 'Original sendable draft';
  const replacement = 'Accepted replacement';
  const replacementPrefill = {
    content: paragraph(replacement), audience: 'organization_private', resolution: false,
  } as const;

  async function openSendableDraft() {
    const composer = setup(layout, undefined, true);
    await composer.open();
    await composer.prefill(paragraph(original));
    const audience = () => composer.control(layout === 'entry' ? 'audience-select' : 'composer-audience');
    const resolution = () => composer.control(layout === 'entry' ? 'resolution-toggle' : 'composer-resolution-toggle');
    const closeStatus = () => composer.control(layout === 'entry' ? 'status-after-posting-select' : 'composer-status-after-posting-select');
    fireEvent.change(closeStatus(), { target: { value: 'status-closed' } });
    expect(audience()).toHaveValue('requester');
    expect(resolution()).toBeChecked();
    expect(closeStatus()).toHaveValue('status-closed');
    expect(composer.send()).toBeEnabled();
    return { ...composer, audience, resolution, closeStatus, handle: composerHandleRef.current!, editorInstance: getEditor()! };
  }

  it.each(['button', 'Ctrl+Enter'])('never sends the preceding draft via %s in the replacement callback', async (path) => {
    const composer = await openSendableDraft();
    const send = () => {
      if (path === 'button') fireEvent.click(composer.send());
      else expect(fireEvent.keyDown(composer.editor(), { key: 'Enter', code: 'Enter', ctrlKey: true })).toBe(false);
    };
    await act(async () => {
      expect(composer.handle.prefill(replacementPrefill, { replace: true })).toEqual({ ok: true });
      send();
    });

    expect.soft(composer.writeComment.mock.calls.some(([note]) => note.includes(original))).toBe(false);
    expect.soft(composer.checkTicketClosure).not.toHaveBeenCalled();
    expect.soft(composer.updateTicket).not.toHaveBeenCalled();
    if (composer.writeComment.mock.calls.length === 0) {
      expect(composer.editor()).toHaveTextContent(replacement);
      expect(composer.audience()).toHaveValue('organization_private');
      expect(composer.resolution()).not.toBeChecked();
      await act(async () => { send(); });
    }

    expect(composer.writeComment).toHaveBeenCalledExactlyOnceWith(
      JSON.stringify([{ type: 'paragraph', content: inlineText(replacement) }]),
      true, false, false, null, undefined, 'organization_private', undefined, undefined,
    );
    const [note, is_internal, is_resolution, , , , audience] = composer.writeComment.mock.calls[0];
    composer.unmount();
    const reloaded = setup(layout, {
      tenant: ticket.tenant, ticket_id: ticket.ticket_id, comment_id: 'race-comment',
      user_id: 'user-1', author_type: 'internal', created_at: ticket.entered_at,
      note, is_internal, is_resolution, audience: audience as ComposerAudience,
    }, true);
    await waitFor(() => expect(document.getElementById('race-comment-clamp')).toHaveTextContent(replacement));
    expect(document.getElementById('race-comment-internal-badge')).toBeInTheDocument();
    expect(document.getElementById('race-comment-resolution-badge')).not.toBeInTheDocument();
    expect(document.getElementById('race-comment-audience-badge')).toHaveTextContent('Organization private');

    await reloaded.open();
    fireEvent.change(reloaded.control(layout === 'entry' ? 'audience-select' : 'composer-audience'), { target: { value: 'requester' } });
    const editor = getEditor()!;
    act(() => { editor.updateBlock(editor.document[0].id, { content: 'Ordinary typed draft' }); });
    await act(async () => { fireEvent.click(reloaded.send()); });
    expect(reloaded.writeComment).toHaveBeenCalledExactlyOnceWith(
      expect.stringContaining('Ordinary typed draft'), false, false, false, null, undefined, 'requester', undefined, undefined,
    );
  });

  it.each(['success', 'rejection', 'false'] as const)('refuses replacement while a write is pending and handles %s', async (outcome) => {
    const composer = await openSendableDraft();
    composer.onSaved.mockImplementation(() => composer.handle.prefill(replacementPrefill, { replace: true }));
    let finishWrite!: (confirmed: boolean) => void;
    let rejectWrite!: (error: Error) => void;
    composer.writeComment.mockReturnValueOnce(new Promise((resolve, reject) => {
      finishWrite = resolve;
      rejectWrite = reject;
    }));
    const editorDocument = JSON.stringify(composer.editorInstance.document);
    const unloadIsPrevented = () => !window.dispatchEvent(new Event('beforeunload', { cancelable: true }));
    const expectOriginalDraft = () => {
      expect(composer.handle.isOpen()).toBe(true);
      expect(composer.handle.hasContent()).toBe(true);
      expect(unloadIsPrevented()).toBe(true);
      expect(JSON.stringify(composer.editorInstance.document)).toBe(editorDocument);
      expect(composer.editor()).toHaveTextContent(original);
      expect(composer.audience()).toHaveValue('requester');
      expect(composer.resolution()).toBeChecked();
      expect(composer.closeStatus()).toHaveValue('status-closed');
    };
    expectOriginalDraft();
    const expectedWrite = [
      JSON.stringify([{ type: 'paragraph', content: inlineText(original) }]),
      false, true, true, null, undefined, 'requester', closeStatusWrite, undefined,
    ];
    const draftCallbackCount = reportDraft.mock.calls.length;
    await act(async () => {
      fireEvent.click(composer.send());
      const result = composer.handle.prefill(replacementPrefill, { replace: true });
      expect.soft(result).toEqual({ ok: false, reason: 'submitting' });
      fireEvent.keyDown(composer.editor(), { key: 'Enter', code: 'Enter', ctrlKey: true });
    });
    expect(composer.writeComment).toHaveBeenCalledExactlyOnceWith(...expectedWrite);
    expect(reportDraft).toHaveBeenCalledTimes(draftCallbackCount);
    expectOriginalDraft();

    await act(async () => {
      if (outcome === 'rejection') rejectWrite(new Error('Deferred comment write rejected'));
      else finishWrite(outcome === 'success');
    });
    if (outcome !== 'success') {
      expectOriginalDraft();
      expect(composer.handle.prefill(replacementPrefill)).toEqual({ ok: false, reason: 'dirty' });
      expect(composer.checkTicketClosure).toHaveBeenCalledExactlyOnceWith(...closeStatusCheck);
      expect(composer.updateTicket).not.toHaveBeenCalled();
      act(() => {
        composer.editorInstance.updateBlock(composer.editorInstance.document[0].id, { content: 'Edited retry' });
      });
      await act(async () => { fireEvent.click(composer.send()); });
      expect(composer.writeComment).toHaveBeenCalledTimes(2);
      expect(composer.writeComment).toHaveBeenLastCalledWith(
        expect.stringContaining('Edited retry'), false, true, true, null, undefined, 'requester', closeStatusWrite, undefined,
      );
    }

    expect(composer.checkTicketClosure).toHaveBeenCalledTimes(outcome === 'success' ? 1 : 2);
    expect(composer.checkTicketClosure).toHaveBeenLastCalledWith(...closeStatusCheck);
    expect(composer.updateTicket).not.toHaveBeenCalled();
    expect(composer.onSaved).toHaveBeenCalled();
    for (const result of composer.onSaved.mock.results) {
      expect(result.value).toEqual({ ok: false, reason: 'submitting' });
    }
    expect(composer.handle.isOpen()).toBe(false);
    expect(composer.handle.hasContent()).toBe(false);
    expect(unloadIsPrevented()).toBe(false);
    expect(composer.editor()).toBeNull();
    await composer.open();
    expect(getEditor()).not.toBe(composer.editorInstance);
    expect(composer.editor().textContent?.trim()).toBe('');
    act(() => {
      expect(composer.handle.prefill(replacementPrefill)).toEqual({ ok: true });
    });
    expect(composer.editor()).toHaveTextContent(replacement);
  });
});

const parentLines = ['First line', 'Second line'] as const;

describe.each(['entry', 'grid'] as const)('TicketDetails %s saved prefill round trip', (layout) => {
  it('keeps ordinary comment edits on the default placeholder path', async () => {
    const saved: IComment = {
      tenant: ticket.tenant,
      ticket_id: ticket.ticket_id,
      comment_id: 'ordinary-comment',
      user_id: 'user-1',
      author_type: 'internal',
      created_at: ticket.entered_at,
      note: JSON.stringify([
        { id: 'intro', type: 'paragraph', content: inlineText('Ordinary note') },
        {
          id: 'parent', type: 'paragraph', content: inlineText('Parent text'),
          children: [{ id: 'child', type: 'paragraph', content: inlineText('Existing child') }],
        },
      ]),
    };
    const comment = setup(layout, saved);
    const editButton = () => document.getElementById('edit-comment-ordinary-comment-button');
    await waitFor(() => expect(editButton()).toBeInTheDocument());
    fireEvent.click(editButton()!);
    await waitFor(() => expect(comment.editor()).toBeInTheDocument());
    const editor = getEditor()!;
    expect(editor.getBlock('child')).toBeDefined();
    act(() => { editor.updateBlock('parent', { content: ' \t ' }); });
    await act(async () => { fireEvent.click(document.getElementById('ordinary-comment-save-btn')!); });

    expect(comment.updateComment).toHaveBeenCalledTimes(1);
    expect(JSON.parse(comment.updateComment.mock.calls[0][1].note!)).toEqual([
      expect.objectContaining({ id: 'intro', content: inlineText('Ordinary note') }),
    ]);
  });

  async function submitAndReload(composer: ReturnType<typeof setup>) {
    expect(composer.send()).toBeEnabled();
    await act(async () => { fireEvent.click(composer.send()); });
    expect(composer.writeComment).toHaveBeenCalledExactlyOnceWith(
      expect.any(String), false, false, false, null, undefined, 'requester', undefined, undefined,
    );
    const saved: IComment = {
      tenant: ticket.tenant,
      ticket_id: ticket.ticket_id,
      comment_id: 'saved-comment',
      user_id: 'user-1',
      author_type: 'internal',
      created_at: ticket.entered_at,
      note: composer.writeComment.mock.calls[0][0],
    };
    composer.unmount();
    return { saved, reloaded: setup(layout, saved) };
  }

  const commentBody = () => within(document.getElementById('saved-comment-clamp')!);

  it('keeps a prefill edited to one named mention visible and editable after reload', async () => {
    const mention = {
      type: 'mention',
      props: { userId: 'mentioned-user', username: '', displayName: 'Morgan Lee' },
    };
    const composer = setup(layout);
    await composer.prefill([{ id: 'mention-draft', type: 'paragraph', content: 'Prefilled text to replace' }], false, false);
    const editor = getEditor()!;
    act(() => { editor.updateBlock('mention-draft', { content: [mention] }); });
    expect(within(composer.editor()).getByText('@[Morgan Lee]')).toHaveAttribute('data-user-id', 'mentioned-user');
    expect(composerHandleRef.current!.hasContent()).toBe(true);
    expect(composerHandleRef.current!.prefill({ content: paragraph('Would overwrite the mention') }))
      .toEqual({ ok: false, reason: 'dirty' });

    const { saved, reloaded } = await submitAndReload(composer);
    expect(JSON.parse(saved.note!)).toEqual([expect.objectContaining({ content: [mention] })]);
    await waitFor(() => {
      expect(document.getElementById('saved-comment-clamp')).toBeInTheDocument();
      expect(commentBody().getByText('@[Morgan Lee]')).toHaveAttribute('data-user-id', 'mentioned-user');
    });

    fireEvent.click(document.getElementById('edit-comment-saved-comment-button')!);
    await waitFor(() => {
      expect(within(reloaded.editor()).getByText('@[Morgan Lee]')).toHaveAttribute('data-user-id', 'mentioned-user');
      expect(getEditor()!.getBlock('mention-draft')?.content).toEqual([mention]);
    });
  });

  it('clears dirty state and refuses to send when a prefill is edited down to whitespace', async () => {
    const composer = setup(layout, undefined, true);
    await composer.prefill([{ id: 'blank-draft', type: 'paragraph', content: 'Remove this text' }], false, false);
    expect(composer.dismissIsGuarded()).toBe(true);
    act(() => { getEditor()!.updateBlock('blank-draft', { content: ' \t ' }); });
    expect(composerHandleRef.current!.hasContent()).toBe(false);
    expect(composer.dismissIsGuarded()).toBe(false);
    if (layout === 'grid') expect(composer.send()).toBeDisabled();
    await act(async () => {
      fireEvent.click(composer.send());
      fireEvent.keyDown(composer.editor(), { key: 'Enter', code: 'Enter', ctrlKey: true });
    });
    expect(composer.writeComment).not.toHaveBeenCalled();
    expect(composer.editor()).toBeInTheDocument();
  });

  const legacyParent = {
    id: 'parent', type: 'paragraph', content: [],
    children: [{ id: 'child', type: 'paragraph', content: inlineText('Existing child') }],
  };

  function legacyComment(blocks: object[]): IComment {
    return {
      tenant: ticket.tenant,
      ticket_id: ticket.ticket_id,
      comment_id: 'ordinary-comment',
      user_id: 'user-1',
      author_type: 'internal',
      created_at: ticket.entered_at,
      note: JSON.stringify(blocks),
    };
  }

  it('omits an ordinary nested-only root and keeps the original count', async () => {
    setup(layout, legacyComment([legacyParent]));
    const emptyCount = layout === 'entry' ? 'All comments (0)' : 'Everything (0)';
    expect(await screen.findByText(emptyCount)).toBeInTheDocument();
    expect(document.getElementById('ordinary-comment-clamp')).not.toBeInTheDocument();
    expect(screen.queryByText('Existing child')).not.toBeInTheDocument();
  });

  it('omits an ordinary trailing empty parent from the body and Edit', async () => {
    const intro = { id: 'intro', type: 'paragraph', content: inlineText('Ordinary note') };
    const reloaded = setup(layout, legacyComment([intro, legacyParent]));
    const body = () => within(document.getElementById('ordinary-comment-clamp')!);
    await waitFor(() => expect(body().getByText('Ordinary note')).toBeInTheDocument());
    expect.soft(body().queryByText('Existing child')).not.toBeInTheDocument();
    fireEvent.click(document.getElementById('edit-comment-ordinary-comment-button')!);
    await waitFor(() => expect(reloaded.editor()).toBeInTheDocument());
    expect.soft(getEditor()!.getBlock('child')).toBeUndefined();
    expect(within(reloaded.editor()).getByText('Ordinary note')).toBeInTheDocument();

    act(() => { getEditor()!.updateBlock('intro', { content: 'Edited ordinary note' }); });
    await act(async () => { fireEvent.click(document.getElementById('ordinary-comment-save-btn')!); });
    expect(reloaded.updateComment).toHaveBeenCalledTimes(1);
    expect(JSON.parse(reloaded.updateComment.mock.calls[0][1].note!)).toEqual([
      expect.objectContaining({ id: 'intro', content: inlineText('Edited ordinary note') }),
    ]);
  });

  it.each([parentLines.join('\n'), ''])('reports a same-turn mounted child edit (parent: %j)', async (parentText) => {
    const composer = setup(layout);
    await composer.open();
    const editor = getEditor()!;
    act(() => { editor.updateBlock(editor.document[0].id, { content: 'Previous ordinary draft' }); });
    expect(composer.editor()).toHaveTextContent('Previous ordinary draft');

    const edited = 'Same-turn child edit';
    const content: PartialBlock[] = [{
      id: 'parent', type: 'paragraph', content: parentText,
      children: [{ id: 'child', type: 'paragraph', content: 'Original nested text' }],
    }];
    act(() => {
      expect(composerHandleRef.current!.prefill(
        { content, audience: 'requester', resolution: false }, { replace: true },
      )).toEqual({ ok: true });
      editor.updateBlock('child', { content: edited });
    });

    const child = expect.objectContaining({ id: 'child', content: inlineText(edited), children: [] });
    const expected = parentText ? [
      expect.objectContaining({ content: inlineText(parentLines[0]), children: [] }),
      expect.objectContaining({ content: inlineText(parentLines[1]), children: [child] }),
    ] : [expect.objectContaining({ content: [], children: [child] })];
    expect(reportDraft).toHaveBeenLastCalledWith(expected);
    const { saved } = await submitAndReload(composer);
    expect(JSON.parse(saved.note!)).toEqual(expected);
    await waitFor(() => {
      const body = commentBody();
      const childElement = body.getAllByText(edited);
      expect(childElement).toHaveLength(1);
      if (parentText) {
        const first = body.getByText(parentLines[0]);
        const second = body.getByText(parentLines[1]);
        expect(first.compareDocumentPosition(second)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
        expect(second.compareDocumentPosition(childElement[0])).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
      }
    });
  });

  describe.each(['closed', 'mounted'] as const)('from a %s composer', (state) => {
    async function prefillAndEdit(content: PartialBlock[]) {
      const composer = setup(layout);
      if (state === 'mounted') {
        await composer.open();
        const editor = getEditor()!;
        act(() => { editor.updateBlock(editor.document[0].id, { content: 'Previous draft' }); });
        expect(composer.editor()).toHaveTextContent('Previous draft');
      }

      await composer.prefill(content, state === 'mounted', false);
      const editor = getEditor()!;
      expect(within(composer.editor()).getAllByText('Original nested text')).toHaveLength(1);
      expect(editor.getBlock('child')).toBeDefined();
      return { composer, editor };
    }

    it.each([
      {
        kind: 'link',
        block: { id: 'rich', type: 'paragraph', content: [
          { type: 'link', href: 'https://example.com', content: 'Reference' },
        ] },
        selector: 'a[href="https://example.com"]',
        text: 'Reference',
      },
      {
        kind: 'table',
        block: { id: 'rich', type: 'table', content: { type: 'tableContent', rows: [{ cells: ['Cell'] }] } },
        selector: 'td',
        text: 'Cell',
      },
    ] satisfies { kind: string; block: PartialBlock; selector: string; text: string }[])(
      'submits a standalone $kind without typing and reloads it into Edit',
      async ({ block, selector, text }) => {
        const composer = setup(layout);
        if (state === 'mounted') await composer.open();
        await composer.prefill([block], false, false);
        expect(composer.editor().querySelector(selector)).toHaveTextContent(text);
        const { saved, reloaded } = await submitAndReload(composer);
        await waitFor(() => {
          expect(document.getElementById('saved-comment-clamp')?.querySelector(selector)).toHaveTextContent(text);
        });

        fireEvent.click(document.getElementById('edit-comment-saved-comment-button')!);
        await waitFor(() => expect(reloaded.editor().querySelector(selector)).toHaveTextContent(text));
        const editor = getEditor()!;
        const rich = editor.getBlock('rich')!;
        expect(rich.type).toBe(block.type);
        act(() => {
          if (block.type === 'table') {
            editor.updateBlock(rich, { content: { type: 'tableContent', rows: [{ cells: ['Updated Cell'] }] } });
          } else {
            editor.updateBlock(rich, { content: [{ type: 'link', href: 'https://example.com', content: 'Updated Reference' }] });
          }
        });
        expect(reloaded.editor().querySelector(selector)).toHaveTextContent('Updated ' + text);
        await act(async () => { fireEvent.click(document.getElementById('saved-comment-save-btn')!); });
        expect(reloaded.updateComment).toHaveBeenCalledTimes(1);
        const note = reloaded.updateComment.mock.calls[0][1].note!;
        reloaded.unmount();
        setup(layout, { ...saved, note });
        await waitFor(() => {
          expect(document.getElementById('saved-comment-clamp')?.querySelector(selector)).toHaveTextContent('Updated ' + text);
        });
      },
    );

    it.each(['shallow', 'deep'] as const)('displays and re-edits a %s nested-only comment', async (depth) => {
      const nestedParent = (child: PartialBlock): PartialBlock => ({
        id: 'parent', type: 'paragraph', content: [], children: [depth === 'shallow' ? child : {
          id: 'middle', type: 'paragraph', content: [], children: [child],
        }],
      });
      const { composer, editor } = await prefillAndEdit([
        nestedParent({ id: 'child', type: 'paragraph', content: 'Original nested text' }),
      ]);
      const expectedNote = (text: string) => {
        const child = expect.objectContaining({ id: 'child', type: 'paragraph', content: inlineText(text), children: [] });
        const nested = depth === 'shallow' ? child : expect.objectContaining({
          id: 'middle', type: 'paragraph', content: [], children: [child],
        });
        return [expect.objectContaining({ id: 'parent', type: 'paragraph', content: [], children: [nested] })];
      };
      act(() => {
        editor.updateBlock('child', { content: 'Edited nested text' });
        editor.insertBlocks([{ id: 'placeholder', type: 'paragraph' }], 'parent', 'after');
      });
      const { saved, reloaded } = await submitAndReload(composer);
      expect(JSON.parse(saved.note!)).toEqual(expectedNote('Edited nested text'));
      await waitFor(() => expect(commentBody().getAllByText('Edited nested text')).toHaveLength(1));

      fireEvent.click(document.getElementById('edit-comment-saved-comment-button')!);
      const commentEditor = getEditor()!;
      expect(within(reloaded.editor()).getAllByText('Edited nested text')).toHaveLength(1);
      expect(commentEditor.getBlock('child')).toBeDefined();
      act(() => {
        commentEditor.updateBlock('child', { content: 'Latest nested text' });
        commentEditor.insertBlocks([{ type: 'paragraph', content: ' \t ' }], 'parent', 'after');
      });

      await act(async () => { fireEvent.click(document.getElementById('saved-comment-save-btn')!); });
      expect(reloaded.updateComment).toHaveBeenCalledTimes(1);
      const updatedNote = reloaded.updateComment.mock.calls[0][1].note!;
      expect(JSON.parse(updatedNote)).toEqual(expectedNote('Latest nested text'));

      reloaded.unmount();
      setup(layout, { ...saved, note: updatedNote });
      await waitFor(() => expect(commentBody().getAllByText('Latest nested text')).toHaveLength(1));
      expect(commentBody().queryByText('Edited nested text')).not.toBeInTheDocument();
    });

    it('submits and displays multiline parent text before one identified child', async () => {
      const { composer, editor } = await prefillAndEdit([{
        id: 'parent', type: 'paragraph', content: parentLines.join('\n'),
        children: [{ id: 'child', type: 'paragraph', content: 'Original nested text' }],
      }]);
      const parent = composer.editor().querySelector('[data-id="parent"] p')!;
      expect(parent.textContent).toBe(parentLines.join(''));
      expect(parent.querySelector('br')).toBeInTheDocument();
      expect(editor.getBlock('parent')!.children.map((child) => child.id)).toEqual(['child']);

      for (const text of ['Edited child', 'Latest child edit']) {
        act(() => { editor.updateBlock('child', { content: text }); });
        expect(reportDraft).toHaveBeenLastCalledWith([
          expect.objectContaining({ content: inlineText(parentLines[0]), children: [] }),
          expect.objectContaining({ content: inlineText(parentLines[1]), children: [
            expect.objectContaining({ id: 'child', content: inlineText(text) }),
          ] }),
        ]);
      }

      const { saved } = await submitAndReload(composer);
      expect(saved.note!.match(/"id":"child"/g)).toHaveLength(1);
      expect(saved.note!.match(/Latest child edit/g)).toHaveLength(1);
      await waitFor(() => {
        const lastLine = commentBody().getByText(parentLines[1]);
        const firstLine = commentBody().getByText(parentLines[0]);
        const children = commentBody().getAllByText('Latest child edit');
        expect(children).toHaveLength(1);
        expect(firstLine.compareDocumentPosition(lastLine)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
        expect(lastLine.compareDocumentPosition(children[0])).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
      });
    });

    it('can submit a multiline parent before any edit without duplicating its child on reload', async () => {
      const { composer } = await prefillAndEdit([{
        id: 'parent', type: 'paragraph', content: parentLines.join('\n'),
        children: [{ id: 'child', type: 'paragraph', content: 'Original nested text' }],
      }]);

      const { saved } = await submitAndReload(composer);
      expect(JSON.parse(saved.note!)).toEqual([
        expect.objectContaining({ content: inlineText(parentLines[0]), children: [] }),
        expect.objectContaining({ content: inlineText(parentLines[1]), children: [
          expect.objectContaining({ id: 'child', content: inlineText('Original nested text') }),
        ] }),
      ]);
      await waitFor(() => expect(commentBody().getAllByText('Original nested text')).toHaveLength(1));
    });
  });
});
