/**
 * @vitest-environment jsdom
 */
import { Editor } from '@tiptap/core';
import Collaboration from '@tiptap/extension-collaboration';
import * as Y from 'yjs';
import { createDocumentContentExtensions } from './documentContentExtensions';
import { createSyncedBodyTracker, type SyncedBodyTracker } from './syncedBodyTracker';

// The parts of HocuspocusProvider the tracker reads, with its counter behaviour.
class FakeProvider {
  status = 'connected';
  synced = false;
  unsynced = 0;
  private listeners = new Map<string, Set<(payload: any) => void>>();

  constructor(ydoc: Y.Doc) {
    ydoc.on('update', (_update, origin) => {
      if (origin !== this) this.setUnsynced(this.unsynced + 1);
    });
  }
  get hasUnsyncedChanges() { return this.unsynced > 0; }
  on(event: string, fn: (payload: any) => void) {
    if (!this.listeners.has(event)) this.listeners.set(event, new Set());
    this.listeners.get(event)!.add(fn);
  }
  off(event: string, fn: (payload: any) => void) { this.listeners.get(event)?.delete(fn); }
  emit(event: string, payload?: unknown) { this.listeners.get(event)?.forEach((fn) => fn(payload)); }
  setUnsynced(count: number) { this.unsynced = count; this.emit('unsyncedChanges', count); }
}

const paragraph = (text: string) => ({ type: 'paragraph', content: [{ type: 'text', text }] });
const body = (...texts: string[]) => ({ type: 'doc', content: texts.map(paragraph) });

describe('syncedBodyTracker', () => {
  let ydoc: Y.Doc;
  let server: Y.Doc;
  let provider: FakeProvider;
  let editor: Editor;
  let tracker: SyncedBodyTracker;

  /** Brings the server's copy to the client, as a sync message would. */
  const receive = () => Y.applyUpdate(ydoc, Y.encodeStateAsUpdate(server, Y.encodeStateVector(ydoc)), provider);
  const deliver = () => Y.applyUpdate(server, Y.encodeStateAsUpdate(ydoc, Y.encodeStateVector(server)));
  const acknowledge = () => { deliver(); provider.setUnsynced(0); };
  const sync = () => {
    receive();
    provider.synced = true;
    provider.emit('synced', { state: true });
  };
  const type = (text: string) => editor.commands.insertContentAt(editor.state.doc.content.size - 1, text);
  const matches = (stored: unknown) => tracker.captureSyncedMatcher()(stored);

  /** A co-editor's text, written on the server's copy. */
  const coEdit = (text: string) => {
    const node = new Y.XmlElement('paragraph');
    node.insert(0, [new Y.XmlText(text)]);
    const fragment = server.getXmlFragment('prosemirror');
    fragment.insert(fragment.length, [node]);
  };

  beforeEach(() => {
    ydoc = new Y.Doc();
    server = new Y.Doc();
    coEdit('stored');
    provider = new FakeProvider(ydoc);
    editor = new Editor({
      extensions: [
        ...createDocumentContentExtensions({ linkOpenOnClick: false, undoRedo: false }),
        Collaboration.configure({ document: ydoc, field: 'prosemirror' }),
      ],
    });
    tracker = createSyncedBodyTracker(editor, ydoc, provider as any);
    sync();
  });
  afterEach(() => {
    tracker.destroy();
    editor.destroy();
  });

  it('starts from the body the server sent', () => {
    expect(editor.getText()).toContain('stored');
    expect(tracker.hasUnsavedEdits()).toBe(false);
    expect(matches(body('stored'))).toBe(true);
    expect(matches(body('something else'))).toBe(false);
  });

  it('a local edit is unsaved until the server acknowledges it', () => {
    type(' mine');
    expect(tracker.hasUnsavedEdits()).toBe(true);
    acknowledge();
    expect(tracker.hasUnsavedEdits()).toBe(false);
    expect(matches(body('stored mine'))).toBe(true);
    // What the server has moved past is no longer a safe thing to overwrite.
    expect(matches(body('stored'))).toBe(false);
  });

  it('a remote edit is not an unsaved edit', () => {
    coEdit('theirs');
    receive();
    expect(tracker.hasUnsavedEdits()).toBe(false);
    expect(matches(body('stored', 'theirs'))).toBe(true);
  });

  it('a lost acknowledgement: the edit stays unsaved, and a server that did get it matches', () => {
    type(' mine');
    deliver();
    provider.status = 'disconnected';
    expect(tracker.hasUnsavedEdits()).toBe(true);
    expect(matches(body('stored mine'))).toBe(true);
    expect(matches(body('stored'))).toBe(true);
  });

  it('text typed while disconnected is not something the server has', () => {
    provider.status = 'disconnected';
    type(' offline');
    expect(tracker.hasUnsavedEdits()).toBe(true);
    expect(matches(body('stored offline'))).toBe(false);
    expect(matches(body('stored'))).toBe(true);
  });

  it('a counter reset by a refused reconnect is not an edit', () => {
    provider.status = 'disconnected';
    provider.setUnsynced(1);
    expect(tracker.hasUnsavedEdits()).toBe(false);
    expect(matches(body('stored'))).toBe(true);
  });

  it('matches older stored formats of the same text, and no unreadable body', () => {
    const blockNote = [{ id: '1', type: 'paragraph', props: {}, content: [{ type: 'text', text: 'stored', styles: {} }], children: [] }];
    expect(matches(blockNote)).toBe(true);
    expect(matches(JSON.stringify(blockNote))).toBe(true);
    expect(matches(JSON.stringify(body('stored')))).toBe(true);
    expect(matches({ type: 'doc', content: [paragraph('stored'), { type: 'paragraph' }] })).toBe(true);
    expect(matches({ type: 'doc', content: [paragraph('stored'), { type: 'notANode' }] })).toBe(false);
    expect(matches(null)).toBe(false);
  });

  it('the matcher still works after the editor is gone', () => {
    const matcher = tracker.captureSyncedMatcher();
    tracker.destroy();
    editor.destroy();
    expect(matcher(body('stored'))).toBe(true);
  });
});
