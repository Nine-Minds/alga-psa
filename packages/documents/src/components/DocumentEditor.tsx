'use client';

import { useCallback, useEffect, useState, useRef } from 'react';
import { toast } from 'react-hot-toast';
import { useEditor, EditorContent, type Editor } from '@tiptap/react';
import { Emoticon } from '@alga-psa/ui/editor';
import { marked } from 'marked';
import { getBlockContent, updateBlockContent } from '../actions/documentBlockContentActions';
import { createDocumentContentExtensions } from '../lib/documentContentExtensions';
import {
  editorImageUploadMessage,
  extractImageFiles,
  insertUploadedImages,
  isEditorImageFile,
  uploadEditorImage,
} from '../lib/editorImageUpload';
import { losesStoredContent, resolveStoredDocumentContent } from '../lib/resolveStoredDocumentContent';
import { FormActions } from '@alga-psa/ui/components/FormActions';
import { Card } from '@alga-psa/ui/components/Card';
import { useRegisterUnsavedChanges } from '@alga-psa/ui/context';
import {
  getErrorMessage,
  isActionMessageError,
  isActionPermissionError,
  type ActionMessageError,
  type ActionPermissionError,
} from '@alga-psa/ui/lib/errorHandling';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { EditorToolbar } from './EditorToolbar';
import styles from './DocumentEditor.module.css';

/**
 * Lets a host that hides the built-in Save button (hideSaveButton) save through
 * the editor itself, so the editor's own unsaved-changes registration stays true
 * to what is actually persisted.
 */
export interface DocumentEditorController {
  /**
   * Persists the current content. On success clears the unsaved-changes state
   * (unless the user kept typing while the save was in flight); on failure
   * rejects and leaves it set. Resolves with the JSON that was written.
   */
  save: () => Promise<string>;
  /**
   * True when the user has edited the body since it was loaded or last saved.
   * Read at call time, so it reflects edits made while a save was in flight.
   */
  hasUnsavedChanges: () => boolean;
  /**
   * False when the initial content failed to load or parse. The editor then
   * shows an empty/partial body that must not be written over the stored one.
   */
  loadedCleanly: () => boolean;
}

class DocumentContentSaveError extends Error {}

interface DocumentEditorProps {
  documentId: string;
  userId: string;
  placeholder?: string;
  editorRef?: React.MutableRefObject<Editor | null>;
  /** Receives a controller for saving from outside (see DocumentEditorController). */
  controllerRef?: React.MutableRefObject<DocumentEditorController | null>;
  onContentChange?: (content: Record<string, any>) => void;
  onUnsavedChangesChange?: (hasUnsavedChanges: boolean) => void;
  hideSaveButton?: boolean;
  /** Pre-loaded block_data. When provided (even as null), skips the getBlockContent fetch. */
  initialContent?: unknown;
  /**
   * Set when this editor replaces one the user was typing in: takes focus at
   * this place once the content is shown. Read on mount only.
   */
  initialSelection?: { from: number; to: number } | null;
  /** Names inline image uploads after the article they were pasted into. */
  imageNamePrefix?: string;
}

const isDocumentActionError = (value: unknown): value is ActionMessageError | ActionPermissionError =>
  isActionPermissionError(value) || isActionMessageError(value);

export function DocumentEditor({
  documentId,
  userId,
  placeholder,
  editorRef,
  controllerRef,
  onContentChange,
  onUnsavedChangesChange,
  hideSaveButton = false,
  initialContent,
  initialSelection,
  imageNamePrefix,
}: DocumentEditorProps) {
  const { t } = useTranslation('features/documents');
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [isSaving, setIsSaving] = useState(false);
  const [editorReady, setEditorReady] = useState(false);
  const [hasUnsavedChanges, setHasUnsavedChanges] = useState(false);
  const contentLoadedRef = useRef(false);
  // Bumped on every tracked edit, so a save only clears the unsaved state when
  // nothing changed between taking the snapshot and the server confirming it.
  const editRevisionRef = useRef(0);
  // Synchronous mirrors of hasUnsavedChanges / load outcome for the controller.
  const hasUnsavedChangesRef = useRef(false);
  const loadFailedRef = useRef(false);

  // Register unsaved changes for navigation protection
  useRegisterUnsavedChanges(`document-editor-${documentId}`, hasUnsavedChanges);

  // useEditor captures its options once, so the toast handler reads t from a
  // ref rather than closing over the first render's copy.
  const tRef = useRef(t);
  tRef.current = t;

  const handleImageUploadError = useCallback((error: unknown) => {
    toast.error(editorImageUploadMessage(error, tRef.current));
  }, []);

  const imageUploadOptionsRef = useRef({ userId, parentDocumentId: documentId, namePrefix: imageNamePrefix });
  imageUploadOptionsRef.current = { userId, parentDocumentId: documentId, namePrefix: imageNamePrefix };

  const uploadImage = useCallback(
    async (file: File) => (await uploadEditorImage(file, imageUploadOptionsRef.current)).url,
    []
  );

  // Initialize the editor
  const editor = useEditor({
    immediatelyRender: false,
    extensions: [
      ...createDocumentContentExtensions({ linkOpenOnClick: false, tableResizable: true }),
      Emoticon,
    ],
    content: '<p></p>',
    editorProps: {
      attributes: {
        class: 'prose prose-sm sm:prose-base max-w-none dark:prose-invert focus:outline-none',
      },
      handlePaste: (view, event, slice) => {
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

        // Intercept plain text pastes that look like markdown
        if (plainText && !htmlText) {
          const markdownPattern = /^#{1,6}\s|^\*\s|^-\s|^\d+\.\s|\*\*[^*]+\*\*|\[.+\]\(.+\)|^```/m;
          if (markdownPattern.test(plainText)) {
            try {
              const html = marked.parse(plainText, { async: false }) as string;
              if (html && html !== `<p>${plainText}</p>\n`) {
                editor?.commands.insertContent(html, {
                  parseOptions: { preserveWhitespace: false },
                });
                return true;
              }
            } catch (e) {
              console.error('Markdown paste conversion failed:', e);
            }
          }
        }

        return false;
      },
      handleDrop: (view, event) => {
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
    onCreate: () => {
      setEditorReady(true);
    },
    onDestroy: () => {
      setEditorReady(false);
    },
    onUpdate: () => {
      // Only track changes after initial content has been loaded
      if (contentLoadedRef.current) {
        editRevisionRef.current += 1;
        hasUnsavedChangesRef.current = true;
        setHasUnsavedChanges(true);
        onUnsavedChangesChange?.(true);
        if (editor) {
          onContentChange?.(editor.getJSON());
        }
      }
    },
  });

  // Load the document content when component mounts
  const initialContentRef = useRef(initialContent);
  useEffect(() => {
    const loadContent = async () => {
      try {
        contentLoadedRef.current = false;
        loadFailedRef.current = false;
        hasUnsavedChangesRef.current = false;
        setHasUnsavedChanges(false);
        setIsLoading(true);

        // Use pre-loaded content when available; otherwise fetch from DB
        let blockData: unknown = null;
        if (initialContentRef.current !== undefined) {
          blockData = initialContentRef.current;
        } else {
          const content = await getBlockContent(documentId);
          if (isDocumentActionError(content)) {
            loadFailedRef.current = true;
            setError(getErrorMessage(content));
            blockData = null;
          } else {
            blockData = content ? content.block_data : null;
          }
        }

        if (blockData) {
          try {
            const stored = resolveStoredDocumentContent(blockData);
            // Showing a blank or partial body here would let Save write it over the stored one.
            if (losesStoredContent(stored)) throw new Error(`Stored document content is ${stored.status}`);
            const { doc } = stored;
            if (doc && editor && !editor.isDestroyed) {
              editor.commands.setContent(doc);
            }
          } catch (parseError) {
            console.error('Error parsing content:', parseError);
            loadFailedRef.current = true;
            setError(t('messages.parseContentFailed', { defaultValue: 'Failed to parse document content' }));
          }
        }
      } catch (err) {
        console.error('Failed to load document content:', err);
        loadFailedRef.current = true;
        setError(t('messages.loadContentFailed', { defaultValue: 'Failed to load document content' }));
      } finally {
        setIsLoading(false);
        // Mark content as loaded so future edits are tracked as unsaved changes
        contentLoadedRef.current = true;
      }
    };

    if (editor && !editor.isDestroyed) {
      loadContent();
    }
  }, [documentId, editor]);

  // Without this, keys typed after the swap go nowhere. Synchronous, because
  // TipTap's focus command waits for an animation frame. Skipped when the user
  // has moved to another field in the meantime.
  const pendingSelectionRef = useRef(initialSelection);
  useEffect(() => {
    const selection = pendingSelectionRef.current;
    if (!selection || isLoading || !editorReady || !editor || editor.isDestroyed) return;
    pendingSelectionRef.current = null;
    if (document.activeElement && document.activeElement !== document.body) return;
    editor.commands.setTextSelection(selection);
    editor.view.focus();
  }, [editor, editorReady, isLoading]);

  // Persist the current content. Throws on failure; clears the unsaved state on
  // success. Shared by the built-in Save button and DocumentEditorController.
  const onUnsavedChangesChangeRef = useRef(onUnsavedChangesChange);
  onUnsavedChangesChangeRef.current = onUnsavedChangesChange;
  const persistContent = useCallback(async () => {
    if (!editor || editor.isDestroyed) {
      throw new DocumentContentSaveError('Editor is not ready');
    }
    const revision = editRevisionRef.current;
    const written = JSON.stringify(editor.getJSON());
    const result = await updateBlockContent(documentId, {
      block_data: written,
      user_id: userId,
    });
    if (isDocumentActionError(result)) {
      throw new DocumentContentSaveError(getErrorMessage(result));
    }
    if (editRevisionRef.current === revision) {
      hasUnsavedChangesRef.current = false;
      setHasUnsavedChanges(false);
      onUnsavedChangesChangeRef.current?.(false);
    }
    return written;
  }, [editor, documentId, userId]);

  // Save the document content
  const handleSave = async () => {
    if (!editor || editor.isDestroyed) return;

    try {
      setIsSaving(true);
      await persistContent();
    } catch (err) {
      if (err instanceof DocumentContentSaveError) {
        setError(err.message);
        return;
      }
      console.error('Failed to save document:', err);
      setError(t('messages.saveFailed', { defaultValue: 'Failed to save document' }));
    } finally {
      setIsSaving(false);
    }
  };

  useEffect(() => {
    if (!controllerRef) return;
    controllerRef.current = {
      save: persistContent,
      hasUnsavedChanges: () => hasUnsavedChangesRef.current,
      loadedCleanly: () => !loadFailedRef.current,
    };
    return () => {
      controllerRef.current = null;
    };
  }, [controllerRef, persistContent]);

  useEffect(() => {
    if (!editorRef) return;
    editorRef.current = editor ?? null;
    return () => {
      editorRef.current = null;
    };
  }, [editor, editorRef]);

  // Cleanup on unmount
  useEffect(() => {
    return () => {
      if (editor && !editor.isDestroyed) {
        editor.destroy();
      }
    };
  }, [editor]);

  if (error) {
    return (
      <Card className="p-card">
        <div className="text-red-500">
          {t('editor.errorPrefix', { defaultValue: 'Error: {{message}}', message: error })}
        </div>
      </Card>
    );
  }

  return (
    <Card className="p-card">
      {!hideSaveButton && (
        <FormActions
          id="document-editor"
          saveId="save-document-button"
          mode="edit"
          isSaving={isSaving}
          saveDisabled={isLoading}
          onSave={handleSave}
          className="mb-field"
        />
      )}

      {isLoading ? (
        <div className="flex justify-center items-center h-64">
          {t('editor.loading', { defaultValue: 'Loading...' })}
        </div>
      ) : (
        editor && editorReady && !editor.isDestroyed ? (
          <div
            className={styles.editorContainer}
            data-placeholder={placeholder || t('editor.placeholder', { defaultValue: 'Start writing...' })}
          >
            <EditorToolbar editor={editor} onUploadImage={uploadImage} onUploadError={handleImageUploadError} />
            <EditorContent editor={editor} />
          </div>
        ) : (
          <div className="flex justify-center items-center h-64">
            {t('editor.initializing', { defaultValue: 'Initializing editor...' })}
          </div>
        )
      )}
    </Card>
  );
}
