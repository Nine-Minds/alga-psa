import type { HocuspocusProvider } from '@hocuspocus/provider';
import type { Editor } from '@tiptap/core';
import type { Node as ProseMirrorNode, Schema } from '@tiptap/pm/model';
import type * as Y from 'yjs';
import { losesStoredContent, resolveStoredDocumentContent } from './resolveStoredDocumentContent';

export interface SyncedBodyTracker {
  /**
   * True when the live document differs from the last one the server
   * acknowledged. Not the provider's unsynced counter: that is reset to 1 on
   * every socket open, so a refused reconnect looks like an edit.
   */
  hasUnsavedEdits: () => boolean;
  /**
   * A check for whether a stored body is one this editor had synced with the
   * server. It holds no reference to the editor, so it outlives it.
   */
  captureSyncedMatcher: () => (storedBody: unknown) => boolean;
  destroy: () => void;
}

// Bounds a long session in which co-editors type and nothing of ours is acknowledged.
const MAX_SYNCED_DOCS = 1_000;

// Trailing empty paragraphs are added by the editor itself and carry no text.
const significantBlocks = (doc: ProseMirrorNode): ProseMirrorNode[] => {
  const blocks: ProseMirrorNode[] = [];
  doc.forEach((block) => blocks.push(block));
  while (blocks.length && blocks[blocks.length - 1].type.name === 'paragraph' && !blocks[blocks.length - 1].childCount) {
    blocks.pop();
  }
  return blocks;
};

const sameBody = (a: ProseMirrorNode, b: ProseMirrorNode): boolean => {
  const left = significantBlocks(a);
  const right = significantBlocks(b);
  return left.length === right.length && left.every((block, index) => block.eq(right[index]));
};

const toStoredNode = (schema: Schema, storedBody: unknown): ProseMirrorNode | null => {
  const stored = resolveStoredDocumentContent(storedBody);
  if (losesStoredContent(stored)) return null;
  try {
    return stored.doc ? schema.nodeFromJSON(stored.doc) : schema.topNodeType.createAndFill();
  } catch (error) {
    console.error('[syncedBodyTracker] Stored body does not fit the editor schema', error);
    return null;
  }
};

/**
 * Follows what a collaborative editor and its server agree on. It keeps
 * references to immutable ProseMirror documents, so nothing is serialized while
 * the user types.
 */
export function createSyncedBodyTracker(
  editor: Editor,
  ydoc: Y.Doc,
  provider: HocuspocusProvider,
): SyncedBodyTracker {
  let acknowledged = editor.state.doc;
  let lastSeen = acknowledged;
  // The acknowledged document and every later one seen while connected. The
  // later ones count too: the server can receive an edit whose acknowledgement
  // is then lost with the connection.
  let synced: ProseMirrorNode[] = [];
  let hasSynced = false;

  const remember = (doc: ProseMirrorNode) => {
    if (synced[synced.length - 1] === doc) return;
    synced.push(doc);
    if (synced.length > MAX_SYNCED_DOCS) synced.shift();
  };

  const acknowledge = () => {
    acknowledged = editor.state.doc;
    synced = [acknowledged];
  };

  // Runs after the editor has taken the change, whichever side made it.
  const handleUpdate = (_update: Uint8Array, origin: unknown) => {
    const doc = editor.state.doc;
    // A change from the server, on top of nothing of ours, is the server's body.
    if (origin === provider && sameBody(lastSeen, acknowledged)) acknowledged = doc;
    lastSeen = doc;
    if (origin === provider || provider.status === 'connected') remember(doc);
  };

  const handleSynced = ({ state }: { state: boolean }) => {
    if (!state || hasSynced) return;
    hasSynced = true;
    if (sameBody(editor.state.doc, acknowledged)) remember(editor.state.doc);
  };

  // Zero means the server has answered everything sent to it.
  const handleUnsyncedChanges = () => {
    if (hasSynced && !provider.hasUnsyncedChanges) acknowledge();
  };

  ydoc.on('update', handleUpdate);
  provider.on('synced', handleSynced);
  provider.on('unsyncedChanges', handleUnsyncedChanges);
  if (provider.synced) {
    hasSynced = true;
    if (!provider.hasUnsyncedChanges) acknowledge();
  }

  return {
    hasUnsavedEdits: () => !editor.state.doc.eq(acknowledged),
    captureSyncedMatcher: () => {
      const docs = [...synced];
      const { schema } = editor;
      return (storedBody) => {
        const stored = toStoredNode(schema, storedBody);
        return stored !== null && docs.some((doc) => sameBody(doc, stored));
      };
    },
    destroy: () => {
      ydoc.off('update', handleUpdate);
      provider.off('synced', handleSynced);
      provider.off('unsyncedChanges', handleUnsyncedChanges);
    },
  };
}
