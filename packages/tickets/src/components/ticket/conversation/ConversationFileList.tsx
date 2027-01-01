'use client';

import { formatBytes } from '@alga-psa/core/formatters';
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import type { TicketConversationViewMessage } from '../../../actions/ticketConversationActions';

/** A message's files, each linked to the download route that checks access to its kind,
 * and a notice naming any that could not be saved. */
export function ConversationFileList({ id, files, missing }: {
  id: string;
  files: TicketConversationViewMessage['files'];
  missing?: string[];
}) {
  const { t } = useTranslation('features/tickets');
  if (!files?.length && !missing?.length) return null;
  return (
    <>
      {missing?.length ? (
        <Alert variant="warning" id={`${id}-missing-files`}>
          <AlertDescription className="break-words">
            {t('navigator.messages.filesMissing', { names: missing.join(', '), interpolation: { escapeValue: false } })}
          </AlertDescription>
        </Alert>
      ) : null}
      {files?.length ? (
        <ul className="space-y-line">
          {files.map((file) => (
            <li key={file.fileId}>
              <a id={`${id}-file-${file.fileId}`} className="break-all text-sm text-[rgb(var(--badge-info-text))] underline"
                href={`/api/${file.source === 'document' ? 'documents/download' : 'conversation-files'}/${file.fileId}`} download={file.fileName}>
                {file.fileName} ({formatBytes(file.size)})
              </a>
            </li>
          ))}
        </ul>
      ) : null}
    </>
  );
}
