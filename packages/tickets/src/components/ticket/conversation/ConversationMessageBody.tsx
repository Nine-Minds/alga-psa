'use client';

import { useMemo } from 'react';
import { RichTextViewer } from '@alga-psa/ui/editor';
import { hasEditorContent } from '@alga-psa/ui/editor/hasEditorContent';
import { createTicketRichTextParagraph, parseTicketRichTextContent } from '../../../lib/ticketRichText';

/** The body of a posted conversation message, formatted as its author wrote it. */
export function ConversationMessageBody({ content }: { content: string | null | undefined }) {
  // Memoized so a re-render does not hand the viewer new blocks and wipe the reader's selection.
  const blocks = useMemo(() => {
    try {
      const parsed = parseTicketRichTextContent(content);
      return hasEditorContent(parsed) ? parsed : null;
    } catch {
      // JSON that is not a document stays readable as the text it is.
      return createTicketRichTextParagraph(content ?? '');
    }
  }, [content]);

  // A file-only message has no body.
  if (!blocks) return null;

  return (
    // The negative margin offsets the editor's 4px padding, which leaves room for the selection ring.
    // `prose` would add literal backticks around inline code, which the author did not write.
    <div className="prose prose-sm -mx-fact w-full min-w-0 max-w-none overflow-hidden break-words text-sm leading-snug [overflow-wrap:anywhere] [&_.bn-editor]:!px-fact [&_code]:before:!content-none [&_code]:after:!content-none">
      {/* Keyed on the content so an edited message gets a fresh viewer. */}
      <RichTextViewer key={content} content={blocks} className="max-w-full" />
    </div>
  );
}
