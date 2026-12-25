import React from 'react';
import { act, fireEvent, render, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, onTestFinished, vi } from 'vitest';
import type { BlockNoteEditor, PartialBlock } from '@blocknote/core';
import type { CannedResponseMergeContext, IComment, ITicket } from '@alga-psa/types';
import { KeyboardShortcutsProvider } from '@alga-psa/ui/keyboard-shortcuts';
import { FeatureFlagBootstrapProvider } from '@alga-psa/ui/capability/bootstrapContext';
import { DismissGuardProvider, useDismissGuard } from '@alga-psa/ui/components/DismissGuard';
import { UnsavedChangesProvider, useUnsavedChanges } from '@alga-psa/ui/context/UnsavedChangesContext';
import type { CommentTimeLogFieldsProps } from '@alga-psa/ui/context';
import type { useRichTextUploadSession } from '@alga-psa/ui/editor/useRichTextUploadSession';
import { composeTicketDataSource, type StagedCommentAttachments } from '../../../lib/ticketDataSource';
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
const { cannedEnabled, loadMergeContext } = vi.hoisted(() => ({
  cannedEnabled: { current: false },
  loadMergeContext: vi.fn<(ticketId: string) => Promise<CannedResponseMergeContext>>(),
}));
export { composerHandleRef, reportDraft, cannedEnabled, loadMergeContext };
const fetchTimeEntriesForTicket = async () => ({ entries: [], ownTotalMinutes: 0, ownEntryCount: 0 });
let renderTimeFields: ((props: CommentTimeLogFieldsProps) => React.ReactNode) | undefined;
let getDraftContent: () => PartialBlock[] | undefined;
export let getEditor: () => BlockNoteEditor<any, any, any> | null | undefined;

// Supply the optional handle at the composer boundary while retaining all of
// TicketDetails' content state and submit wiring.
vi.mock('../TicketConversation', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../TicketConversation')>();
  return {
    ...actual,
    default: (props: React.ComponentProps<typeof actual.default>) => {
      getDraftContent = () => props.commentDraft?.read().writeContent ?? props.committedCommentContent;
      return (
        <actual.default {...props} composerHandleRef={handleEnabled.current ? composerHandleRef : undefined} onNewCommentContentChange={(content) => {
          reportDraft(content);
          props.onNewCommentContentChange?.(content);
        }} />
      );
    },
  };
});
vi.mock('../bento/BentoTimelineTile', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../bento/BentoTimelineTile')>();
  return {
    ...actual,
    BentoTimelineTile: (props: React.ComponentProps<typeof actual.BentoTimelineTile>) => {
      getDraftContent = () => props.commentDraft?.read().writeContent ?? props.committedCommentContent;
      return (
        <actual.BentoTimelineTile {...props} composerHandleRef={handleEnabled.current ? composerHandleRef : undefined} onNewCommentContentChange={(content) => {
          reportDraft(content);
          props.onNewCommentContentChange?.(content);
        }} />
      );
    },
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
  useSchedulingCallbacks: () => ({ renderCommentTimeLog: renderTimeFields, fetchTimeEntriesForTicket }),
  useStopwatchElapsedMs: () => null,
  useStopwatch: () => ({ session: null, serverOffsetMs: 0, refresh: vi.fn() }),
  useQuickAddClient: () => ({ renderQuickAddContact: () => null, renderQuickAddInteraction: () => null }),
}));
vi.mock('@alga-psa/ui/lib/i18n/client', () => ({
  useOptionalI18n: () => null,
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
vi.mock('../../cannedResponses/useCannedResponsePermissions', () => ({
  useCannedResponsePermissions: () => ({ read: cannedEnabled.current }),
}));
vi.mock('../../../actions/cannedResponseActions', () => {
  const item = {
    canned_response_id: 'canned-1', name: 'Private canned response', preview: 'Private response body',
    body: JSON.stringify([{ type: 'paragraph', content: [{ type: 'text', text: 'Private response for {{ticket.title}}', styles: {} }] }]),
  };
  return {
    getCannedResponseMergeContext: loadMergeContext,
    listVisibleCannedResponses: vi.fn(async () => [item]),
    searchCannedResponses: vi.fn(async () => [item]),
    recordCannedResponseUse: vi.fn(async () => {}),
  };
});
vi.mock('../../../actions/comment-actions/commentReactionActions', () => ({
  getCommentsReactionsBatch: vi.fn(async () => ({ reactions: {}, userNames: {} })),
  toggleCommentReaction: vi.fn(),
}));
vi.mock('../TicketInfo', () => ({ default: () => null }));
vi.mock('../TicketProperties', () => ({
  default: ({ timeDescription, onTimeDescriptionChange }: React.ComponentProps<typeof import('../TicketProperties').default>) =>
    renderTimeFields ? <input aria-label="Work description" value={timeDescription} onChange={(event) => onTimeDescriptionChange(event.target.value)} /> : null,
}));
vi.mock('../TicketActivityTimeline', () => ({ TicketActivityTimeline: () => null }));
vi.mock('../TicketDocumentsSection', () => ({ default: () => null }));
vi.mock('../TicketEmailNotifications', () => ({ default: () => null }));
vi.mock('../TicketOriginBadge', () => ({ default: () => null }));
vi.mock('../TicketNavigation', () => ({ default: () => null }));
vi.mock('../bento/BentoHero', () => ({ BentoHero: () => null }));

export const ticket = {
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
export const paragraph = (content: string): PartialBlock[] => [{ type: 'paragraph', content }];
type DiscardAttachments = NonNullable<Parameters<typeof useRichTextUploadSession>[0]['discardCommentAttachmentDraftsAction']>;

export function setup(layout: 'entry' | 'grid' = 'entry', initialComment?: IComment, multipleAudiences = false, options: {
  native?: boolean;
  oldestFirst?: boolean;
  platform?: 'mac' | 'other';
  withHandle?: boolean;
  audiences?: readonly ComposerAudience[];
  defaultAudience?: ComposerAudience;
  renderTimeFields?: typeof renderTimeFields;
  wrapDataSource?: (source: typeof nativeTicketDataSource, children: React.ReactNode, readOnly: boolean) => React.ReactNode;
  staging?: StagedCommentAttachments;
  renderSibling?: (readOnly: boolean) => React.ReactNode;
} = {}) {
  renderTimeFields = options.renderTimeFields;
  const writeComment = vi.fn<NonNullable<React.ComponentProps<typeof TicketDetails>['onAddComment']>>(async () => true);
  let savedComment = initialComment;
  const updateComment = vi.fn(async (_commentId: string, changes: Partial<IComment>) => {
    savedComment = { ...savedComment!, ...changes };
  });
  const updateTicket = vi.fn(async () => {});
  const onSaved = vi.fn<() => unknown>();
  const overrideResolution = vi.fn<typeof nativeTicketDataSource.comments.addTicketCommentWithCache>();
  const checkTicketClosure = vi.fn<typeof nativeTicketDataSource.closeRules.checkTicketClosure>(async () => ({ wouldClose: true, allowed: true, failures: [], canOverride: false }));
  const writeReply = vi.fn<typeof nativeTicketDataSource.comments.createComment>(async () => 'saved-reply');
  const discardAttachments = vi.fn<DiscardAttachments>(
    async ({ documentIds }) => ({ deletedDocumentIds: documentIds, failures: [] }),
  );
  const onComposerCancel = vi.fn<() => void>(() => { options.staging?.clear(); });
  const uploadAttachment = vi.fn(async () => ({
    success: true,
    document: { document_id: 'attachment-document', file_id: 'attachment-file', document_name: 'original.txt' },
  }));
  const dataSource = composeTicketDataSource(nativeTicketDataSource, {
    conversation: { defaultAudience: options.defaultAudience, audiences: options.native ? undefined : options.audiences ?? (multipleAudiences ? ['requester', 'organization_private'] : ['requester']) },
    screen: { onComposerCancel, stagedCommentAttachments: options.staging },
    capabilities: {
      checklist: false, externalLinks: false, documents: false, credentials: false,
      timeEntry: Boolean(options.renderTimeFields), commentTimeEntry: Boolean(options.renderTimeFields), billing: false, scheduling: false, sla: false, materials: false,
    },
    comments: {
      findCommentsByTicketId: vi.fn(async () => initialComment ? [initialComment] : []),
      findCommentById: vi.fn(async () => savedComment ?? null),
      updateComment,
      addTicketCommentWithCache: overrideResolution,
      createComment: writeReply,
      // Exercise per-document failures supported by the upload session. The native action infers an empty failure list.
      discardCommentAttachmentDrafts: discardAttachments as unknown as typeof nativeTicketDataSource.comments.discardCommentAttachmentDrafts,
    },
    viewer: {
      setTicketLayoutPreference: vi.fn(async () => ({ success: true as const })),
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
  let navigationIsGuarded: (() => boolean) | undefined;
  function NavigationGuardProbe() {
    navigationIsGuarded = useUnsavedChanges().hasAnyUnsavedChanges;
    return null;
  }
  const renderScreen = (readOnly: boolean) => {
    const content = (<>
          <TicketDetails
            bootstrap={{
              ...entryLayoutBootstrap,
              ...(layout === 'grid' ? { layoutPreference: { layout, timelineOrder: options.oldestFirst ? 'asc' : 'desc' } } : {}),
              ...(options.renderTimeFields ? { canCreateTimeEntries: true, canApplyChecklistTemplates: false, canViewCommentMetadataDebug: false, canManageWorkflows: false } : {}),
            }}
            initialTicket={ticket}
            initialBoard={options.renderTimeFields ? { ...board, enable_live_ticket_timer: false } : board}
            initialComments={initialComment ? [initialComment] : []}
            statusOptions={[{ value: 'status-closed', label: 'Closed', is_closed: true, board_id: 'board-1' }]}
            onAddComment={options.wrapDataSource ? undefined : writeComment}
            onTicketUpdate={updateTicket}
            onSaved={onSaved}
            uploadTicketAttachmentAction={uploadAttachment}
          />
          {options.renderSibling?.(readOnly)}
      </>);
    const source = readOnly ? readOnlySource : dataSource;
    const screenView = (
      <KeyboardShortcutsProvider platform={options.platform ?? 'other'}>
        {options.wrapDataSource ? options.wrapDataSource(source, content, readOnly) : (
          <TicketDataSourceProvider dataSource={source}>{content}</TicketDataSourceProvider>
        )}
      </KeyboardShortcutsProvider>
    );
    return multipleAudiences ? (
      <FeatureFlagBootstrapProvider initialFeatureFlags={{ 'capability:co-managed': true }}>
        <UnsavedChangesProvider><DismissGuardHarness><NavigationGuardProbe />{screenView}</DismissGuardHarness></UnsavedChangesProvider>
      </FeatureFlagBootstrapProvider>
    ) : options.native ? <UnsavedChangesProvider><DismissGuardHarness><NavigationGuardProbe />{screenView}</DismissGuardHarness></UnsavedChangesProvider> : screenView;
  };
  handleEnabled.current = options.withHandle ?? true;
  const view = render(renderScreen(false));
  let prefix = layout === 'entry' ? 'ticket-details-conversation' : 'ticket-details-bento-timeline-tile';
  const control = (suffix: string) => document.getElementById(`${prefix}-${suffix}`)!;
  const editor = () => view.container.querySelector<HTMLElement>('.block-note-editor')!;
  return {
    writeComment,
    overrideResolution,
    async switchTo(next: 'entry' | 'grid') {
      fireEvent.click(document.getElementById(`ticket-layout-toggle-${next}`)!);
      prefix = next === 'entry' ? 'ticket-details-conversation' : 'ticket-details-bento-timeline-tile';
      await waitFor(() => expect(document.querySelector(`[id^="${prefix}-"]`)).toBeInTheDocument());
    },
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
    draftContent: () => getDraftContent(),
    unmount: view.unmount,
    setReadOnly: (readOnly: boolean) => view.rerender(renderScreen(readOnly)),
    navigationIsGuarded: () => navigationIsGuarded?.(),
    dismissIsGuarded: () => dismissRegistry.current?.hasDirty(),
    send: () => control(prefix === 'ticket-details-conversation' ? 'add-comment-btn' : 'composer-send'),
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
  cannedEnabled.current = false;
  loadMergeContext.mockReset();
  vi.stubGlobal('matchMedia', vi.fn(() => ({
    matches: false,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  })));
});
afterEach(() => vi.unstubAllGlobals());

export const inlineText = (text: string) => [{ type: 'text', text, styles: {} }];

/** Test the ticket side of the staging contract without depending on a server picker. */
export function createStagingFixture() {
  let files: readonly File[] = [];
  let editsLocked = false;
  const listeners = new Set<() => void>();
  const update = (next: readonly File[]) => {
    files = next;
    listeners.forEach((listener) => listener());
  };
  return {
    getSnapshot: () => files,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    lockEdits: () => {
      editsLocked = true;
      return () => { editsLocked = false; };
    },
    clear: () => update([]),
    add: (file: File) => { if (!editsLocked) update([...files, file]); },
  };
}

export function pasteText(editor: HTMLElement, content: string) {
  vi.stubGlobal('ClipboardEvent', Event);
  fireEvent.paste(editor, {
    clipboardData: { types: ['text/plain'], getData: (type: string) => type === 'text/plain' ? content : '' },
  });
}

export function installRangeGeometry() {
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

export function observeGridWidth() {
  let notify: (() => void) | undefined;
  vi.stubGlobal('ResizeObserver', class {
    constructor(private readonly update: () => void) {}
    observe(target: Element) {
      if (target.hasAttribute('data-tier')) notify = this.update;
    }
    unobserve() {}
    disconnect() {
      if (notify === this.update) notify = undefined;
    }
  });

  return async (width: number, tier: 'narrow' | 'medium' | 'wide') => {
    const board = document.querySelector('[data-tier]')!;
    expect(notify).toBeDefined();
    const bounds = vi.spyOn(board, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, width, 600));
    try {
      await act(async () => { notify!(); });
      expect(board).toHaveAttribute('data-tier', tier);
    } finally {
      bounds.mockRestore();
    }
  };
}
