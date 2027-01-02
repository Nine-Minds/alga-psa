'use client';

import { formatBytes } from '@alga-psa/core/formatters';
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import type { TicketConversationViewMessage } from '../../../actions/ticketConversationActions';

const REFUSAL_KEYS: Record<NonNullable<TicketConversationViewMessage['refusedFiles']>[number]['reason'], string> = {
  too_large: 'tooLarge', too_many: 'tooMany', type: 'type', security: 'security', invalid: 'invalid',
};

/** A message's files, each linked to the download route that checks access to its kind,
 * with notices naming any that could not be saved or were refused. */
export function ConversationFileList({ id, files, missing, refused }: {
  id: string;
  files: TicketConversationViewMessage['files'];
  missing?: string[];
  refused?: TicketConversationViewMessage['refusedFiles'];
}) {
  const { t } = useTranslation('features/tickets');
  if (!files?.length && !missing?.length && !refused?.length) return null;
  const shownName = (name: string) => name || t('navigator.messages.unnamedFile');
  return (
    <>
      {missing?.length ? (
        <Alert variant="warning" id={`${id}-missing-files`}>
          <AlertDescription className="break-words">
            {t('navigator.messages.filesMissing', {
              names: missing.map(shownName).join(', '), interpolation: { escapeValue: false },
            })}
          </AlertDescription>
        </Alert>
      ) : null}
      {refused?.length ? (
        <Alert variant="warning" id={`${id}-refused-files`}>
          <AlertDescription className="break-words">
            <p>{t('navigator.messages.filesRefused.title')}</p>
            <ul>
              {refused.map((file, index) => (
                <li key={index}>
                  {t(`navigator.messages.filesRefused.${REFUSAL_KEYS[file.reason]}`, {
                    name: shownName(file.name), interpolation: { escapeValue: false },
                  })}
                </li>
              ))}
            </ul>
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
