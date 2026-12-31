'use client';

import { formatBytes } from '@alga-psa/core/formatters';
import type { TicketConversationViewMessage } from '../../../actions/ticketConversationActions';

/** A message's protected files, each linked to the download route that checks access. */
export function ConversationFileList({ id, files }: { id: string; files: TicketConversationViewMessage['files'] }) {
  if (!files || files.length === 0) return null;
  return (
    <ul className="space-y-line">
      {files.map((file) => (
        <li key={file.fileId}>
          <a id={`${id}-file-${file.fileId}`} className="break-all text-sm text-[rgb(var(--badge-info-text))] underline"
            href={`/api/conversation-files/${file.fileId}`} download={file.fileName}>
            {file.fileName} ({formatBytes(file.size)})
          </a>
        </li>
      ))}
    </ul>
  );
}
