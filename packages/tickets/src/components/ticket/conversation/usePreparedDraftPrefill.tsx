'use client';

import { useCallback, useState } from 'react';
import type { PartialBlock } from '@blocknote/core';
import { Button } from '@alga-psa/ui/components/Button';
import { ConfirmationDialog } from '@alga-psa/ui/components/ConfirmationDialog';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { createTicketRichTextParagraph } from '../../../lib/ticketRichText';

export interface PreparedDraftPrefill {
  revision: number;
  content: string;
  fileCount: number;
  onPublished: (commentId: string) => void;
}

/** One editor-only prefill. The caller keeps its native opening, submission and discard paths. */
export function usePreparedDraftPrefill({
  id, prefill, editorKey, hasContent, disabled, scheduling, apply,
}: {
  id: string;
  prefill?: PreparedDraftPrefill;
  editorKey: number;
  hasContent: boolean;
  disabled?: boolean;
  scheduling: boolean;
  apply: (blocks: PartialBlock[]) => void;
}) {
  const { t } = useTranslation('features/tickets');
  const [confirm, setConfirm] = useState<{ revision: number; editorKey: number } | null>(null);
  const [inserted, setInserted] = useState<{ draft: PreparedDraftPrefill; blocks: PartialBlock[]; editorKey: number } | null>(null);
  const [insertionKey, setInsertionKey] = useState(0);
  const current = inserted?.editorKey === editorKey ? inserted : null;
  const insert = (draft: PreparedDraftPrefill) => {
    const blocks = draft.content.split(/\r?\n/).flatMap(createTicketRichTextParagraph);
    setConfirm(null);
    setInserted({ draft, blocks, editorKey });
    setInsertionKey((value) => value + 1);
    apply(blocks);
  };
  const reset = useCallback(() => {
    setConfirm(null);
    setInserted(null);
  }, []);
  const available = prefill && prefill.revision !== current?.draft.revision;
  const confirming = Boolean(available && confirm?.editorKey === editorKey && prefill.revision === confirm.revision);
  return {
    editorKey: insertionKey ? `${editorKey}-${insertionKey}` : editorKey,
    initialContent: current?.blocks,
    confirming,
    // Use the revision the editor received, even if another tab replaces the saved draft.
    onPublished: current?.draft.onPublished,
    reset,
    control: available ? (
      <>
        <Button id={`${id}-insert-prepared-draft`} type="button" variant="outline" size="sm" disabled={disabled}
          onClick={() => hasContent ? setConfirm({ revision: prefill.revision, editorKey }) : insert(prefill)}>
          {t('sharing.insert')}
        </Button>
        <ConfirmationDialog id={`${id}-replace-editor-text`} isOpen={confirming}
          onClose={() => setConfirm(null)} onConfirm={() => { if (!disabled && confirming) insert(prefill); }}
          title={t('sharing.replaceEditorTitle')} message={t('sharing.replaceEditorMessage')}
          confirmLabel={t('sharing.replaceEditor')} />
      </>
    ) : null,
    fileNotice: current && current.draft.fileCount > 0
      ? (
        <p id={`${id}-prepared-draft-files`} role="status" className="text-sm text-muted-foreground">
          {scheduling
            ? t('sharing.scheduledFiles')
            : t('sharing.insertedFiles', { count: current.draft.fileCount })}
        </p>
      )
      : null,
  };
}
