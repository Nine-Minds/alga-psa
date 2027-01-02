'use client';

import { formatBytes } from '@alga-psa/core/formatters';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import type { EmailConversationEnvelope } from '@alga-psa/ee-email-conversations';

/** Exactly what goes out, read from the envelope the server holds. */
export function EmailEnvelopeSummary({ id, envelope, isNew }: {
  id: string;
  envelope: EmailConversationEnvelope;
  isNew?: (address: string) => boolean;
}) {
  const { t } = useTranslation('features/tickets');
  const from = envelope.from.name ? `${envelope.from.name} <${envelope.from.email}>` : envelope.from.email;
  const addresses = (list: string[]) => list.length === 0 ? t('navigator.email.none') : (
    <ul className="space-y-line">
      {list.map((address) => (
        <li key={address} className="break-all">
          {address}
          {isNew?.(address) && <strong className="ms-toolbar">{t('navigator.email.newAddress')}</strong>}
        </li>
      ))}
    </ul>
  );
  return (
    <div id={id} className="min-w-0 space-y-field text-sm">
      <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-toolbar gap-y-line">
        <dt className="font-medium">{t('navigator.email.from')}</dt>
        <dd id={`${id}-from`} className="break-all">{from}</dd>
        <dt className="font-medium">{t('navigator.email.to')}</dt>
        <dd id={`${id}-to`}>{addresses(envelope.to)}</dd>
        <dt className="font-medium">{t('navigator.email.cc')}</dt>
        <dd id={`${id}-cc`}>{addresses(envelope.cc)}</dd>
        <dt className="font-medium">{t('navigator.email.subject')}</dt>
        <dd id={`${id}-subject`} className="break-words">{envelope.subject}</dd>
        <dt className="font-medium">{t('navigator.email.files')}</dt>
        <dd id={`${id}-files`}>
          {envelope.files.length === 0 ? t('navigator.email.none') : (
            <ul className="space-y-line">
              {envelope.files.map((file) => (
                <li key={file.fileId} className="break-all">{`${file.fileName} (${formatBytes(file.size)})`}</li>
              ))}
            </ul>
          )}
        </dd>
      </dl>
      <p id={`${id}-body`} className="max-h-[40vh] overflow-auto whitespace-pre-wrap break-words rounded border border-border p-tile">
        {envelope.bodyText}
      </p>
      <p className="text-muted-foreground">{t('navigator.email.replyTracking')}</p>
    </div>
  );
}
