import React, { useState } from 'react';
import { Card, CardHeader, CardTitle, CardContent } from '@alga-psa/ui/components/Card';
import { Skeleton } from '@alga-psa/ui/components/Skeleton';
import { Button } from '@alga-psa/ui/components/Button';
import { useContactNotes } from '@alga-psa/clients/hooks';
import { DEFAULT_BLOCK, TextEditor } from '@alga-psa/ui/editor';
import { Save, Loader2 } from 'lucide-react';
import { Alert, AlertDescription, AlertTitle } from '@alga-psa/ui/components/Alert';
import { PartialBlock } from '@blocknote/core';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';

interface ContactNotesPanelProps {
  contactId: string;
  /**
   * Legacy plain-text notes from the old system.
   * Displayed read-only above the rich text editor for backward compatibility.
   */
  legacyNotes?: string | null;
}

export const ContactNotesPanel: React.FC<ContactNotesPanelProps> = ({
  contactId,
  legacyNotes
}) => {
  const { t } = useTranslation('msp/contacts');
  const {
    noteContent,
    noteDocument,
    lastUpdated,
    isLoading,
    error,
    saveNote,
    refresh,
    isSaving
  } = useContactNotes(contactId);

  // Track local edits for saving (avoid jitter from revalidation).
  const [editorContent, setEditorContent] = useState<PartialBlock[] | null>(null);

  const handleSave = async () => {
    const contentToSave = editorContent ?? noteContent ?? DEFAULT_BLOCK;
    await saveNote(contentToSave);
  };

  if (isLoading) {
    return <Skeleton className="h-64" />;
  }

  return (
    <Card className="bg-white">
      <CardHeader>
        <div className="flex flex-row items-center justify-between">
          <CardTitle>{t('contactNotesPanel.title', { defaultValue: 'Notes' })}</CardTitle>
          <Button
            id="save-contact-note-btn"
            variant="ghost"
            size="sm"
            className="text-primary-600 hover:text-primary-700 hover:bg-primary-50"
            onClick={handleSave}
            disabled={isSaving || !!error}
          >
            {isSaving ? (
              <Loader2 size={14} className="animate-spin" />
            ) : (
              <Save size={14} />
            )}
            {t('common:actions.save')}
          </Button>
        </div>
      </CardHeader>
      <CardContent>
        {/* Legacy notes display for backward compatibility */}
        {legacyNotes && legacyNotes.trim() !== '' && (
          <div className="bg-gray-100 dark:bg-gray-800 border border-gray-200 dark:border-gray-700 rounded-md p-tile mb-block">
            <h4 className="text-sm font-medium text-gray-700 dark:text-gray-300 mb-title">
              {t('contactNotesPanel.legacy.initialNote', { defaultValue: 'Initial note' })}
            </h4>
            <p className="whitespace-pre-wrap text-sm text-gray-600 dark:text-gray-400">{legacyNotes}</p>
          </div>
        )}

        {error && (
          <div className="mb-block">
            <Alert variant="destructive">
              <AlertTitle>{t('contactNotesPanel.errors.loadTitle', { defaultValue: 'Notes failed to load' })}</AlertTitle>
              <AlertDescription>
                <div className="flex items-center justify-between gap-toolbar">
                  <span className="text-sm">
                    {error instanceof Error
                      ? error.message
                      : t('contactNotesPanel.errors.unknown', { defaultValue: 'Unknown error' })}
                  </span>
                  <Button
                    id="retry-contact-notes-btn"
                    variant="outline"
                    size="sm"
                    onClick={() => void refresh()}
                  >
                    {t('common.actions.retry', { defaultValue: 'Retry' })}
                  </Button>
                </div>
              </AlertDescription>
            </Alert>
          </div>
        )}
        <div className="min-h-[200px]">
          <TextEditor
            id={`contact-${contactId}-notes-editor`}
            // Remount when the backing document changes (or first loads) so saved notes show up on open.
            key={`${contactId}-${noteDocument?.document_id ?? 'new'}-${noteContent ? 'loaded' : 'empty'}`}
            initialContent={
              noteContent && Array.isArray(noteContent) && noteContent.length > 0
                ? noteContent
                : typeof noteContent === 'string'
                ? noteContent
                : DEFAULT_BLOCK
            }
            onContentChange={setEditorContent}
          />
        </div>

        {lastUpdated && (
          <div className="flex justify-end mt-2">
            <span className="text-xs text-gray-500">
              {t('contactNotesPanel.lastUpdated', { defaultValue: 'Last updated: {{date}}', date: new Date(lastUpdated).toLocaleString() })}
            </span>
          </div>
        )}
      </CardContent>
    </Card>
  );
};
