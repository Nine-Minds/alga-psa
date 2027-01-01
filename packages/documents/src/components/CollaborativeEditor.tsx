'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { toast } from 'react-hot-toast';
import { EditorContent, useEditor } from '@tiptap/react';
import Collaboration from '@tiptap/extension-collaboration';
import CollaborationCaret from '@tiptap/extension-collaboration-caret';
import { prosemirrorJSONToYXmlFragment } from 'y-prosemirror';
import {
  Emoticon,
  createYjsProvider,
  EmojiSuggestionExtension,
  EmojiSuggestionPopup,
  MentionSuggestionExtension,
  MentionSuggestionPopup,
} from '@alga-psa/ui/editor';
import type { EmojiSuggestionState, MentionSuggestionState, MentionSuggestionUser } from '@alga-psa/ui/editor';
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';
import { Card } from '@alga-psa/ui/components/Card';
import { PresenceBar } from '@alga-psa/ui/presence/PresenceBar';
import {
  getErrorMessage,
  isActionMessageError,
  isActionPermissionError,
  type ActionMessageError,
  type ActionPermissionError,
} from '@alga-psa/ui/lib/errorHandling';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { EditorToolbar } from './EditorToolbar';
import { handleMarkdownPaste } from './markdownPaste';
import styles from './CollaborativeEditor.module.css';
import { getBlockContent, updateBlockContent } from '../actions/documentBlockContentActions';
import { getDocumentRoomToken } from '../actions/collaborativeEditingActions';
import { DOCUMENT_ROOM_RECONNECT_GRACE_MS, DocumentRoomCredentialDeniedError, startDocumentRoomConnection } from '../lib/documentRoomConnection';
import { createDocumentContentExtensions } from '../lib/documentContentExtensions';
import {
  editorImageUploadMessage,
  extractImageFiles,
  insertUploadedImages,
  isEditorImageFile,
  uploadEditorImage,
} from '../lib/editorImageUpload';
import { isRawMarkdownInProsemirror, convertRawMarkdownProsemirror } from '../lib/blockContentFormat';
import { losesStoredContent, resolveStoredDocumentContent } from '../lib/resolveStoredDocumentContent';
import { createSyncedBodyTracker, type SyncedBodyTracker } from '../lib/syncedBodyTracker';

const isDocumentActionError = (value: unknown): value is ActionMessageError | ActionPermissionError =>
  isActionPermissionError(value) || isActionMessageError(value);

/**
 * 'reconnecting' means a socket that was connected is gone (planned credential
 * renewal or a brief drop) and is expected back within
 * DOCUMENT_ROOM_RECONNECT_GRACE_MS. 'disconnected' after a first connection is
 * a real loss: the grace window ran out, or renewal/credentials failed.
 */
export type CollaborativeConnectionStatus = 'connecting' | 'connected' | 'reconnecting' | 'disconnected';
type ConnectionStatus = CollaborativeConnectionStatus;

type PresenceUser = {
  id: string;
  name: string;
  color: string;
};

export interface CollaborativeEditorHandle {
  /** The live document, or null when the stored one could not be loaded. */
  getJSON: () => Record<string, unknown> | null;
  /**
   * False when the stored body could not be loaded in full. No editor is shown
   * then, and nothing may be written over the stored body.
   */
  loadedCleanly: () => boolean;
  /**
   * True once this provider has completed its first `synced` (state true) for
   * its document and room, and for the rest of that provider's life. Hocuspocus
   * reports 'connected' on the first message even when that message is a
   * refusal, so only this proves the live document holds the room's content
   * rather than an empty, never-synced one.
   */
  hasSynced: () => boolean;
  /** Reads the provider live: local edits the server has not acknowledged yet. */
  hasUnsyncedChanges: () => boolean;
  /**
   * Resolves true once the provider is connected with no unsynced changes,
   * false if that does not happen within timeoutMs.
   */
  waitForSync: (timeoutMs: number) => Promise<boolean>;
  /** True when the live document holds edits the server has not acknowledged. */
  hasUnsavedEdits: () => boolean;
  /**
   * The live document and what is known about it, for carrying it into another
   * editor. Stays usable after this one unmounts. Null when the stored body
   * could not be loaded.
   */
  captureForFallback: () => CollaborativeFallbackCapture | null;
}

export interface CollaborativeFallbackCapture {
  content: Record<string, unknown>;
  unsaved: boolean;
  /** Whether a stored body is one this editor had synced with the server. */
  matchesSynced: (storedBody: unknown) => boolean;
  /** Where the user was typing; null when this editor did not have focus. */
  selection: { from: number; to: number } | null;
}

interface CollaborativeEditorProps {
  documentId: string;
  tenantId: string;
  userId: string;
  userName: string;
  placeholder?: string;
  editorRef?: React.MutableRefObject<CollaborativeEditorHandle | null>;
  searchMentions?: (query: string) => Promise<MentionSuggestionUser[]>;
  onConnectionStatusChange?: (status: ConnectionStatus) => void;
  onSyncStateChange?: (synced: boolean) => void;
  onUsersChange?: (users: PresenceUser[]) => void;
  /** Pre-loaded block_data to seed Y.js fragment instead of fetching from DB. */
  initialContent?: unknown;
  /** Whether the AI assistant experimental feature is enabled. */
  aiAssistantEnabled?: boolean;
  /** Names inline image uploads after the article they were pasted into. */
  imageNamePrefix?: string;
}

const USER_COLORS = [
  '#0ea5e9',
  '#14b8a6',
  '#f97316',
  '#ef4444',
  '#8b5cf6',
  '#22c55e',
  '#eab308',
  '#ec4899',
];

const hashString = (value: string) => {
  let hash = 0;
  for (let i = 0; i < value.length; i += 1) {
    hash = (hash << 5) - hash + value.charCodeAt(i);
    hash |= 0;
  }
  return Math.abs(hash);
};

const getUserColor = (userId: string) => {
  const index = hashString(userId) % USER_COLORS.length;
  return USER_COLORS[index];
};

const buildPresenceUsers = (
  states: Array<[number, { user?: PresenceUser }]>,
  fallbackColor: string,
  fallbackName: string
) => {
  const users = states
    .map(([clientId, state]) => {
      if (!state.user) return null;
      return {
        id: state.user.id || `${clientId}`,
        name: state.user.name || fallbackName,
        color: state.user.color || fallbackColor,
      } as PresenceUser;
    })
    .filter(Boolean) as PresenceUser[];

  const seen = new Set<string>();
  return users.filter((user) => {
    if (seen.has(user.id)) return false;
    seen.add(user.id);
    return true;
  });
};

export function CollaborativeEditor({
  documentId,
  tenantId,
  userId,
  userName,
  placeholder,
  editorRef,
  searchMentions,
  onConnectionStatusChange,
  onSyncStateChange,
  onUsersChange,
  initialContent,
  aiAssistantEnabled = false,
  imageNamePrefix,
}: CollaborativeEditorProps) {
  const { t } = useTranslation('features/documents');
  const roomName = useMemo(() => `document:${tenantId}:${documentId}`, [tenantId, documentId]);
  const { provider, ydoc } = useMemo(
    () =>
      createYjsProvider(roomName, {
        parameters: {
          tenantId,
          userId,
        },
        connect: false,
      }),
    [roomName, tenantId, userId]
  );
  const userColor = useMemo(() => getUserColor(userId), [userId]);

  const [connectionStatus, setConnectionStatus] = useState<ConnectionStatus>('connecting');
  const [hasUnsyncedChanges, setHasUnsyncedChanges] = useState(false);
  const [isSynced, setIsSynced] = useState(false);
  const [editorReady, setEditorReady] = useState(false);
  const [connectedUsers, setConnectedUsers] = useState<PresenceUser[]>([]);
  const [emojiState, setEmojiState] = useState<EmojiSuggestionState>(null);
  const [mentionState, setMentionState] = useState<MentionSuggestionState>(null);
  const hasInitializedContent = useRef(false);
  // Latched by the first `synced` (state true); reset per provider (see effect).
  const hasSyncedRef = useRef(false);
  const initialContentRef = useRef(initialContent);
  // Set when the stored body cannot be edited without losing part of it. The
  // ref is the synchronous mirror read through the handle.
  const [loadError, setLoadError] = useState<string | null>(null);
  const loadFailedRef = useRef(false);

  // Parents commonly pass these as inline arrows, so their identity changes on
  // every parent render. Held in refs so the provider effect below can leave
  // them out of its dependency list.
  // Reconnect-grace bookkeeping (see handleStatus). Refs, not state: the status
  // handler is registered once per provider.
  const hasConnectedRef = useRef(false);
  const connectionLostRef = useRef(false);
  const reconnectGraceTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const publishStatusRef = useRef<((status: ConnectionStatus) => void) | undefined>(undefined);
  const clearGraceTimerRef = useRef<(() => void) | undefined>(undefined);
  const onConnectionStatusChangeRef = useRef(onConnectionStatusChange);
  const onSyncStateChangeRef = useRef(onSyncStateChange);
  const onUsersChangeRef = useRef(onUsersChange);
  onConnectionStatusChangeRef.current = onConnectionStatusChange;
  onSyncStateChangeRef.current = onSyncStateChange;
  onUsersChangeRef.current = onUsersChange;

  const handleEmojiStateChange = useCallback((state: EmojiSuggestionState) => {
    setEmojiState(state);
  }, []);

  const handleMentionStateChange = useCallback((state: MentionSuggestionState) => {
    setMentionState(state);
  }, []);

  // useEditor captures its options once, so the toast handler reads t from a
  // ref rather than closing over the first render's copy.
  const tRef = useRef(t);
  tRef.current = t;

  const handleImageUploadError = useCallback((error: unknown) => {
    toast.error(editorImageUploadMessage(error, tRef.current));
  }, []);

  const imageUploadOptions = useMemo(
    () => ({ userId, parentDocumentId: documentId, namePrefix: imageNamePrefix }),
    [userId, documentId, imageNamePrefix]
  );
  const imageUploadOptionsRef = useRef(imageUploadOptions);
  imageUploadOptionsRef.current = imageUploadOptions;

  const uploadImage = useCallback(
    async (file: File) => (await uploadEditorImage(file, imageUploadOptionsRef.current)).url,
    []
  );

  const editor = useEditor({
    immediatelyRender: false,
    extensions: [
      ...createDocumentContentExtensions({ linkOpenOnClick: false, undoRedo: false, tableResizable: true }),
      Emoticon,
      EmojiSuggestionExtension.configure({
        onStateChange: handleEmojiStateChange,
      }),
      MentionSuggestionExtension.configure({
        onStateChange: handleMentionStateChange,
      }),
      Collaboration.configure({
        document: ydoc,
        field: 'prosemirror',
      }),
      CollaborationCaret.configure({
        provider,
        user: {
          id: userId,
          name: userName,
          color: userColor,
        },
        render: (user) => {
          const cursor = document.createElement('span');
          cursor.classList.add('collaboration-caret');
          cursor.style.borderColor = user.color;

          const label = document.createElement('span');
          label.classList.add('collaboration-caret__label');
          label.style.backgroundColor = user.color;
          label.textContent = user.name;
          cursor.appendChild(label);

          return cursor;
        },
      }),
    ],
    editorProps: {
      attributes: {
        class: 'prose prose-sm sm:prose-base max-w-none dark:prose-invert focus:outline-none',
      },
      handlePaste: () => {
        return false;
      },
      handleDOMEvents: {
        paste: (_view, event) => {
          const imageFiles = extractImageFiles(event.clipboardData?.items);
          if (imageFiles.length > 0) {
            event.preventDefault();
            void insertUploadedImages(editor, imageFiles, {
              ...imageUploadOptionsRef.current,
              onError: handleImageUploadError,
            });
            return true;
          }
          const plainText = event.clipboardData?.getData('text/plain');
          const htmlText = event.clipboardData?.getData('text/html');
          return handleMarkdownPaste(plainText, htmlText, (html) => {
            editor?.commands.insertContent(html, {
              parseOptions: { preserveWhitespace: false },
            });
          });
        },
        drop: (view, event) => {
          const imageFiles = Array.from(event.dataTransfer?.files ?? []).filter(isEditorImageFile);
          if (imageFiles.length === 0) return false;
          event.preventDefault();
          const at = view.posAtCoords({ left: event.clientX, top: event.clientY })?.pos;
          void insertUploadedImages(editor, imageFiles, {
            ...imageUploadOptionsRef.current,
            at,
            onError: handleImageUploadError,
          });
          return true;
        },
      },
    },
    onCreate: () => {
      setEditorReady(true);
    },
    onDestroy: () => {
      setEditorReady(false);
    },
  });

  const trackerRef = useRef<SyncedBodyTracker | null>(null);
  // Declared before the content is initialized, so that is tracked too.
  useEffect(() => {
    if (!editor || !editorReady || editor.isDestroyed) return;
    const tracker = createSyncedBodyTracker(editor, ydoc, provider);
    trackerRef.current = tracker;
    return () => {
      tracker.destroy();
      trackerRef.current = null;
    };
  }, [editor, editorReady, ydoc, provider]);

  // Expose editor handle to parent via ref
  useEffect(() => {
    if (!editorRef) return;
    editorRef.current = editor && editorReady && !editor.isDestroyed
      ? {
          getJSON: () => (loadFailedRef.current ? null : editor.getJSON()),
          loadedCleanly: () => !loadFailedRef.current,
          hasSynced: () => hasSyncedRef.current,
          hasUnsyncedChanges: () => provider.hasUnsyncedChanges,
          waitForSync: (timeoutMs: number) =>
            new Promise<boolean>((resolve) => {
              const isSettled = () => provider.status === 'connected' && !provider.hasUnsyncedChanges;
              if (isSettled()) {
                resolve(true);
                return;
              }
              const finish = (result: boolean) => {
                clearTimeout(timer);
                provider.off('status', check);
                provider.off('unsyncedChanges', check);
                resolve(result);
              };
              const check = () => {
                if (isSettled()) finish(true);
              };
              const timer = setTimeout(() => finish(false), timeoutMs);
              provider.on('status', check);
              provider.on('unsyncedChanges', check);
            }),
          hasUnsavedEdits: () => trackerRef.current?.hasUnsavedEdits() ?? false,
          captureForFallback: () => {
            const tracker = trackerRef.current;
            if (loadFailedRef.current || !tracker) return null;
            return {
              content: editor.getJSON(),
              unsaved: tracker.hasUnsavedEdits(),
              matchesSynced: tracker.captureSyncedMatcher(),
              selection: editor.isFocused
                ? { from: editor.state.selection.from, to: editor.state.selection.to }
                : null,
            };
          },
        }
      : null;
    return () => { if (editorRef) editorRef.current = null; };
  }, [editor, editorReady, editorRef, provider]);

  useEffect(() => {
    provider.awareness?.setLocalStateField('user', {
      id: userId,
      name: userName,
      color: userColor,
    });

    const publishStatus = (status: ConnectionStatus) => {
      setConnectionStatus(status);
      onConnectionStatusChangeRef.current?.(status);
    };
    publishStatusRef.current = publishStatus;

    const clearGraceTimer = () => {
      if (reconnectGraceTimerRef.current) clearTimeout(reconnectGraceTimerRef.current);
      reconnectGraceTimerRef.current = undefined;
    };
    clearGraceTimerRef.current = clearGraceTimer;

    const handleStatus = ({ status }: { status: ConnectionStatus }) => {
      if (status === 'connected') {
        hasConnectedRef.current = true;
        connectionLostRef.current = false;
        clearGraceTimer();
        publishStatus(status);
        return;
      }
      // The provider emits 'disconnected' for the planned close during
      // credential renewal as well as for real drops. After a first connection,
      // hold that back as 'reconnecting' and only report the loss if the socket
      // does not return in time. Before the first connection (waiting for a room
      // token) and after a terminal failure it is reported as it is.
      if (status === 'disconnected' && hasConnectedRef.current && !connectionLostRef.current) {
        if (!reconnectGraceTimerRef.current) {
          publishStatus('reconnecting');
          reconnectGraceTimerRef.current = setTimeout(() => {
            reconnectGraceTimerRef.current = undefined;
            connectionLostRef.current = true;
            publishStatus('disconnected');
          }, DOCUMENT_ROOM_RECONNECT_GRACE_MS);
        }
        return;
      }
      if (status === 'connecting' && reconnectGraceTimerRef.current) return;
      publishStatus(status);
    };

    // A new provider (document or room changed) has not synced yet.
    hasSyncedRef.current = false;

    const handleSynced = ({ state }: { state: boolean }) => {
      if (state) hasSyncedRef.current = true;
      setIsSynced(state);
      onSyncStateChangeRef.current?.(state);
    };

    const handleUnsyncedChanges = (count: number) => {
      setHasUnsyncedChanges(count > 0);
    };

    const handleAwarenessChange = () => {
      const awarenessStates = provider.awareness?.getStates?.();
      if (!awarenessStates) return;
      const users = buildPresenceUsers(
        Array.from(awarenessStates.entries()),
        userColor,
        t('editor.presence.unknownUser', { defaultValue: 'User' })
      );
      setConnectedUsers(users);
      onUsersChangeRef.current?.(users);
    };

    const handleAuthenticationFailed = ({ reason }: { reason: string }) => {
      clearGraceTimer();
      connectionLostRef.current = true;
      publishStatus('disconnected');
      toast.error(reason);
    };

    provider.on('status', handleStatus);
    provider.on('synced', handleSynced);
    provider.on('unsyncedChanges', handleUnsyncedChanges);
    provider.on('awarenessChange', handleAwarenessChange);
    provider.on('authenticationFailed', handleAuthenticationFailed);

    handleStatus({ status: provider.status as ConnectionStatus });
    handleSynced({ state: provider.synced });
    setHasUnsyncedChanges(provider.hasUnsyncedChanges);
    handleAwarenessChange();

    return () => {
      clearGraceTimer();
      provider.off('status', handleStatus);
      provider.off('synced', handleSynced);
      provider.off('unsyncedChanges', handleUnsyncedChanges);
      provider.off('awarenessChange', handleAwarenessChange);
      provider.off('authenticationFailed', handleAuthenticationFailed);
      provider.destroy();
      ydoc.destroy();
    };
    // `t` and the callback props are deliberately not dependencies: re-running
    // this destroys the Yjs provider, which silently detaches the editor from
    // Hocuspocus (local edits stop reaching the server) and leaves the room
    // empty for the next snapshot save.
  }, [provider, ydoc, userId, userName, userColor]);

  useEffect(() => {
    let active = true;
    const issueToken = async () => {
      const result = await getDocumentRoomToken(documentId);
      if (isDocumentActionError(result)) {
        const message = getErrorMessage(result);
        if ('permissionError' in result) throw new DocumentRoomCredentialDeniedError(message);
        throw new Error(message);
      }
      return { token: result.token, expiresAt: result.expiresAt };
    };
    const reportRenewalFailure = (error: unknown) => {
      if (!active) return;
      const message = error instanceof Error ? error.message : t('editor.connection.restoreFailed', {
        defaultValue: 'Unable to restore collaborative editing. Check your connection and document access, then reload the editor.',
      });
      console.error('[CollaborativeEditor] Failed to restore document room connection:', error);
      clearGraceTimerRef.current?.();
      connectionLostRef.current = true;
      publishStatusRef.current?.('disconnected');
      toast.error(message);
    };
    const connection = startDocumentRoomConnection(provider, issueToken, reportRenewalFailure);
    void connection.ready.catch(reportRenewalFailure);
    return () => {
      active = false;
      connection.stop();
    };
  }, [documentId, provider]);

  useEffect(() => {
    if (!editor || !editorReady) return;
    if (hasInitializedContent.current) return;

    const failLoad = (message: string) => {
      loadFailedRef.current = true;
      hasInitializedContent.current = true;
      setLoadError(message);
    };
    const parseFailedMessage = () =>
      tRef.current('messages.parseContentFailed', { defaultValue: 'Failed to parse document content' });

    const initializeFromBlockContent = async () => {
      let stored = initialContentRef.current === undefined
        ? null
        : resolveStoredDocumentContent(initialContentRef.current);
      // Checked before the room syncs, so nothing can be typed into it meanwhile.
      if (stored && losesStoredContent(stored)) {
        failLoad(parseFailedMessage());
        return;
      }

      if (!provider.synced) {
        await new Promise<void>((resolve) => {
          const handleSynced = ({ state }: { state: boolean }) => {
            if (!state) return;
            provider.off('synced', handleSynced);
            resolve();
          };
          provider.on('synced', handleSynced);
        });
      }

      const fragment = ydoc.getXmlFragment('prosemirror');
      if (fragment.length > 0) {
        // Check if existing Y.js content is raw markdown in paragraphs
        const json = editor.getJSON();
        if (isRawMarkdownInProsemirror(json)) {
          const converted = convertRawMarkdownProsemirror(json);
          // Update Y.js fragment directly — editor.commands.setContent
          // doesn't persist when the Collaboration extension manages content.
          ydoc.transact(() => {
            fragment.delete(0, fragment.length);
            prosemirrorJSONToYXmlFragment(editor.schema, converted, fragment);
          });
        }
        hasInitializedContent.current = true;
        return;
      }

      try {
        // Use pre-loaded content when available; otherwise fetch from DB
        if (!stored) {
          const content = await getBlockContent(documentId);
          if (isDocumentActionError(content)) {
            console.error('[CollaborativeEditor] Failed to load block content:', getErrorMessage(content));
            failLoad(getErrorMessage(content));
            return;
          }
          stored = resolveStoredDocumentContent(content ? content.block_data : null);
        }
        // The live server stores whatever is put into the room, so a partial
        // document must never get there.
        if (losesStoredContent(stored)) {
          failLoad(parseFailedMessage());
          return;
        }

        const { doc, converted } = stored;
        if (doc) {
          prosemirrorJSONToYXmlFragment(editor.schema, doc, fragment);
          if (converted) {
            try {
              const persistResult = await updateBlockContent(documentId, {
                block_data: JSON.stringify(doc),
                user_id: userId,
              });
              if (isDocumentActionError(persistResult)) {
                throw new Error(getErrorMessage(persistResult));
              }
            } catch (persistError) {
              console.error('[CollaborativeEditor] Failed to persist converted block content:', persistError);
            }
          }
        }
      } catch (error) {
        console.error('[CollaborativeEditor] Failed to initialize from block content:', error);
        failLoad(tRef.current('messages.loadContentFailed', { defaultValue: 'Failed to load document content' }));
      } finally {
        hasInitializedContent.current = true;
      }
    };

    void initializeFromBlockContent();
  }, [editor, editorReady, provider, ydoc, documentId]);

  const saveStatus = connectionStatus === 'disconnected' || connectionStatus === 'reconnecting'
    ? t('editor.status.offline', { defaultValue: 'Offline — changes will sync when reconnected' })
    : hasUnsyncedChanges
      ? t('common:actions.saving')
      : t('editor.status.allChangesSaved', { defaultValue: 'All changes saved' });

  const saveStatusLabel = connectionStatus === 'connected' && !isSynced
    ? t('editor.status.syncing', { defaultValue: '{{status}} (syncing)', status: saveStatus })
    : saveStatus;

  const connectionLabel = connectionStatus === 'connected'
    ? t('editor.connection.connected', { defaultValue: 'Connected' })
    : connectionStatus === 'connecting'
      ? t('editor.connection.connecting', { defaultValue: 'Connecting' })
      : connectionStatus === 'reconnecting'
      ? t('editor.connection.reconnecting', { defaultValue: 'Reconnecting' })
      : t('editor.connection.disconnected', { defaultValue: 'Disconnected' });

  if (loadError) {
    return (
      <Card className="p-card">
        <Alert variant="destructive">
          <AlertDescription>
            {t('editor.errorPrefix', { defaultValue: 'Error: {{message}}', message: loadError })}
          </AlertDescription>
        </Alert>
      </Card>
    );
  }

  return (
    <Card className="p-card">
      <div className={styles.header}>
        <PresenceBar
          users={connectedUsers}
          showNames
          className={styles.presenceBar}
        />
        <div className={styles.statusBar}>
          <div className={styles.connectionStatus} data-status={connectionStatus}>
            <span className={styles.statusDot} />
            <span>{connectionLabel}</span>
          </div>
          <div className={styles.saveStatus}>{saveStatusLabel}</div>
        </div>
      </div>

      {editor && editorReady && !editor.isDestroyed ? (
        <div
          className={styles.editorContainer}
          data-placeholder={placeholder || t('editor.placeholder', { defaultValue: 'Start writing...' })}
          style={{ position: 'relative' }}
        >
          <EditorToolbar editor={editor} onUploadImage={uploadImage} onUploadError={handleImageUploadError} />
          <EditorContent editor={editor} />
          <EmojiSuggestionPopup editor={editor} suggestionState={emojiState} />
          {searchMentions && (
            <MentionSuggestionPopup
              editor={editor}
              suggestionState={mentionState}
              searchMentions={searchMentions}
              aiAssistantEnabled={aiAssistantEnabled}
            />
          )}
        </div>
      ) : (
        <div className="flex justify-center items-center h-64">
          {t('editor.initializing', { defaultValue: 'Initializing editor...' })}
        </div>
      )}
    </Card>
  );
}
