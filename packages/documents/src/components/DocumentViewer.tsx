'use client';

import { useEffect, useMemo } from 'react';
import { EditorContent, useEditor } from '@tiptap/react';
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { createDocumentContentExtensions } from '../lib/documentContentExtensions';
import { resolveStoredDocumentContent } from '../lib/resolveStoredDocumentContent';

interface DocumentViewerProps {
  content: unknown;
  /** Typography of the document body. */
  className?: string;
}

const DEFAULT_CLASS_NAME = 'prose prose-sm sm:prose lg:prose-lg xl:prose-2xl mx-auto';

export function DocumentViewer({ content, className = DEFAULT_CLASS_NAME }: DocumentViewerProps) {
  const { t } = useTranslation('features/documents');
  const { status, doc, text } = useMemo(() => resolveStoredDocumentContent(content), [content]);

  const editor = useEditor({
    immediatelyRender: false,
    editable: false,
    extensions: createDocumentContentExtensions({ linkOpenOnClick: true }),
    content: doc,
    editorProps: {
      attributes: {
        class: className,
      },
    },
  });

  useEffect(() => {
    if (!editor || editor.isDestroyed) return;
    editor.commands.setContent(doc);
  }, [editor, doc]);

  if (status === 'empty') {
    return (
      <p className="text-muted-foreground">
        {t('viewer.empty', { defaultValue: 'This document is empty.' })}
      </p>
    );
  }

  if (status === 'unreadable') {
    return (
      <div className="space-y-field">
        <Alert variant="warning">
          <AlertDescription>
            {t('viewer.unreadable', {
              defaultValue: 'This document cannot be displayed. Any text that could be read is shown below.',
            })}
          </AlertDescription>
        </Alert>
        {text && <div className="whitespace-pre-wrap break-words">{text}</div>}
      </div>
    );
  }

  if (!editor || editor.isDestroyed) {
    return (
      <div className="flex justify-center items-center h-64">
        {t('editor.loading', { defaultValue: 'Loading...' })}
      </div>
    );
  }

  return (
    <div className="space-y-field">
      {status === 'degraded' && (
        <Alert variant="warning">
          <AlertDescription>
            {t('viewer.degraded', {
              defaultValue: 'Some parts of this document cannot be displayed. The text that could be read is shown.',
            })}
          </AlertDescription>
        </Alert>
      )}
      <EditorContent editor={editor} />
    </div>
  );
}
