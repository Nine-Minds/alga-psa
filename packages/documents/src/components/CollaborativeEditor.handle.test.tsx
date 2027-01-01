/**
 * @vitest-environment jsdom
 */
import React from 'react';
import { act, render } from '@testing-library/react';
import { CollaborativeEditor, type CollaborativeEditorHandle } from './CollaborativeEditor';

type Listener = (payload: any) => void;
const listeners = new Map<string, Set<Listener>>();
const emit = (event: string, payload?: unknown) =>
  act(() => { [...(listeners.get(event) ?? [])].forEach((fn) => fn(payload)); });

const mockProvider = {
  awareness: { getStates: vi.fn(() => new Map()), setLocalStateField: vi.fn() },
  on: vi.fn((event: string, fn: Listener) => {
    if (!listeners.has(event)) listeners.set(event, new Set());
    listeners.get(event)!.add(fn);
  }),
  off: vi.fn((event: string, fn: Listener) => { listeners.get(event)?.delete(fn); }),
  setConfiguration: vi.fn(),
  connect: vi.fn(async () => undefined),
  disconnect: vi.fn(),
  destroy: vi.fn(),
  configuration: { websocketProvider: { webSocket: null, on: vi.fn(), off: vi.fn() } },
  status: 'disconnected',
  synced: false,
  hasUnsyncedChanges: false,
};
const mockYdoc = { getXmlFragment: vi.fn(() => ({ length: 1 })), destroy: vi.fn() };
const liveJson = { type: 'doc', content: [] };

const editorState = vi.hoisted(() => ({ created: false, isFocused: false }));
// Covered with a real editor in lib/syncedBodyTracker.test.ts; the editor here is a stub.
const tracker = vi.hoisted(() => ({
  hasUnsavedEdits: vi.fn(() => false),
  matcher: () => true,
  captureSyncedMatcher: vi.fn(),
  destroy: vi.fn(),
}));
vi.mock('../lib/syncedBodyTracker', () => ({ createSyncedBodyTracker: () => tracker }));
vi.mock('@tiptap/react', () => ({
  useEditor: vi.fn((options: any) => {
    if (!editorState.created) {
      editorState.created = true;
      options?.onCreate?.();
    }
    return {
      schema: {},
      isDestroyed: false,
      commands: {},
      getJSON: () => liveJson,
      get isFocused() { return editorState.isFocused; },
      state: { selection: { from: 3, to: 5 } },
    };
  }),
  EditorContent: () => null,
}));
vi.mock('./EditorToolbar', () => ({ EditorToolbar: () => null }));
vi.mock('@alga-psa/ui/components/AvatarIcon', () => ({ default: () => null }));
vi.mock('@alga-psa/ui/editor', () => ({
  Emoticon: {},
  createYjsProvider: vi.fn(() => ({ provider: mockProvider, ydoc: mockYdoc })),
  AiResponseBlock: {},
  EmojiSuggestionExtension: { configure: vi.fn(() => ({})) },
  EmojiSuggestionPopup: () => null,
  MentionNode: {},
  MentionSuggestionExtension: { configure: vi.fn(() => ({})) },
  MentionSuggestionPopup: () => null,
}));
vi.mock('../actions/documentBlockContentActions', () => ({ getBlockContent: vi.fn(), updateBlockContent: vi.fn() }));
vi.mock('../actions/collaborativeEditingActions', () => ({
  getDocumentRoomToken: vi.fn(async () => ({ token: 't', expiresAt: Date.now() + 900_000 })),
}));
vi.mock('react-hot-toast', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

function mount(documentId = 'doc-1') {
  const editorRef: React.MutableRefObject<CollaborativeEditorHandle | null> = { current: null };
  const view = render(
    <CollaborativeEditor documentId={documentId} tenantId="tenant-1" userId="user-1" userName="User" editorRef={editorRef} />
  );
  return { editorRef, ...view };
}

describe('CollaborativeEditor handle', () => {
  beforeEach(() => {
    listeners.clear();
    editorState.created = false;
    editorState.isFocused = false;
    mockProvider.status = 'disconnected';
    mockProvider.synced = false;
    mockProvider.hasUnsyncedChanges = false;
  });
  afterEach(() => vi.useRealTimers());

  describe('hasSynced', () => {
    it('is false until the first synced (true); a connection alone does not count', () => {
      const { editorRef } = mount();
      expect(editorRef.current!.hasSynced()).toBe(false);
      // Hocuspocus reports 'connected' on the first message, even a refusal.
      mockProvider.status = 'connected';
      emit('status', { status: 'connected' });
      emit('synced', { state: false });
      expect(editorRef.current!.hasSynced()).toBe(false);
      emit('synced', { state: true });
      expect(editorRef.current!.hasSynced()).toBe(true);
    });

    it('stays true for the life of the provider, through a drop and a synced=false', () => {
      const { editorRef } = mount();
      emit('synced', { state: true });
      emit('status', { status: 'disconnected' });
      emit('synced', { state: false });
      expect(editorRef.current!.hasSynced()).toBe(true);
    });

    it('is true when the provider had already synced at mount', () => {
      mockProvider.synced = true;
      const { editorRef } = mount();
      expect(editorRef.current!.hasSynced()).toBe(true);
    });
  });

  describe('hasUnsyncedChanges', () => {
    it('reads the provider live, not React state', () => {
      const { editorRef } = mount();
      expect(editorRef.current!.hasUnsyncedChanges()).toBe(false);
      // No `unsyncedChanges` event and no re-render in between.
      mockProvider.hasUnsyncedChanges = true;
      expect(editorRef.current!.hasUnsyncedChanges()).toBe(true);
    });
  });

  describe('fallback capture', () => {
    it('reports unsaved edits from the tracker, not the provider counter', () => {
      const { editorRef } = mount();
      mockProvider.hasUnsyncedChanges = true;
      expect(editorRef.current!.hasUnsavedEdits()).toBe(false);
      tracker.hasUnsavedEdits.mockReturnValueOnce(true);
      expect(editorRef.current!.hasUnsavedEdits()).toBe(true);
    });

    it('captures the live content with its synced state, usable after unmount', () => {
      tracker.captureSyncedMatcher.mockReturnValue(tracker.matcher);
      const { editorRef, unmount } = mount();
      const captured = editorRef.current!.captureForFallback()!;
      unmount();
      expect(captured).toEqual({ content: liveJson, unsaved: false, matchesSynced: tracker.matcher, selection: null });
      expect(tracker.destroy).toHaveBeenCalled();
    });

    it('captures the selection only while the user is in the editor', () => {
      const { editorRef } = mount();
      editorState.isFocused = true;
      expect(editorRef.current!.captureForFallback()!.selection).toEqual({ from: 3, to: 5 });
    });
  });

  describe('waitForSync', () => {
    it('resolves true at once when connected with nothing unsynced', async () => {
      mockProvider.status = 'connected';
      const { editorRef } = mount();
      await expect(editorRef.current!.waitForSync(1_000)).resolves.toBe(true);
    });

    it('resolves true once the provider reconnects and its changes are acknowledged', async () => {
      mockProvider.hasUnsyncedChanges = true;
      const { editorRef } = mount();
      const pending = editorRef.current!.waitForSync(5_000);
      mockProvider.status = 'connected';
      emit('status', { status: 'connected' });
      mockProvider.hasUnsyncedChanges = false;
      emit('unsyncedChanges', 0);
      await expect(pending).resolves.toBe(true);
    });

    it('stays pending while connected with unsynced changes, then resolves false on timeout', async () => {
      vi.useFakeTimers();
      mockProvider.status = 'connected';
      mockProvider.hasUnsyncedChanges = true;
      const { editorRef } = mount();
      const result = vi.fn();
      void editorRef.current!.waitForSync(3_000).then(result);
      await vi.advanceTimersByTimeAsync(2_999);
      expect(result).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(result).toHaveBeenCalledWith(false);
    });

    it('removes its listeners when it settles', async () => {
      vi.useFakeTimers();
      const { editorRef } = mount();
      const before = (listeners.get('status')?.size ?? 0) + (listeners.get('unsyncedChanges')?.size ?? 0);
      const pending = editorRef.current!.waitForSync(1_000);
      await vi.advanceTimersByTimeAsync(1_000);
      await expect(pending).resolves.toBe(false);
      const after = (listeners.get('status')?.size ?? 0) + (listeners.get('unsyncedChanges')?.size ?? 0);
      expect(after).toBe(before);
    });
  });
});
