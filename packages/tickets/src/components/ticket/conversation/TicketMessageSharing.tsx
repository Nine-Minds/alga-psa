'use client';

import { useContext, useEffect, useState } from 'react';
import { Button } from '@alga-psa/ui/components/Button';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import type { ConversationShareDetails } from '@alga-psa/conversations/server';
import { TicketConversationViewContext } from '../TicketConversationViewContext';

export function TicketMessageSharing({ id, commentId, conversationId = null, publishedShareTicketId, readOnly }: {
  id: string;
  commentId: string;
  conversationId?: string | null;
  publishedShareTicketId?: string;
  readOnly?: boolean;
}) {
  const view = useContext(TicketConversationViewContext);
  const sharing = conversationId === null && view.hidden ? undefined : view.sharing;
  const { t } = useTranslation('features/tickets');
  const readDetails = sharing && (sharing.hasNamedConversations || sharing.ticketId === publishedShareTicketId)
    ? sharing.readDetails : undefined;
  const [result, setResult] = useState<{
    read: typeof readDetails; commentId: string; details: ConversationShareDetails | null;
  }>();
  useEffect(() => {
    if (!readDetails) return;
    let active = true;
    readDetails(commentId).then((details) => {
      if (active) setResult({ read: readDetails, commentId, details });
    }).catch(() => { /* Origin is supplementary to the message. */ });
    return () => { active = false; };
  }, [commentId, readDetails]);

  if (!sharing) return null;
  const details = result?.read === readDetails && result?.commentId === commentId ? result.details : null;
  const origin = details?.origin;
  const canShare = !readOnly && sharing.destinations.some((destination) => destination.conversationId !== conversationId);
  if (!origin && !canShare && !details?.files.length) return null;
  return (
    <div className="flex flex-wrap items-center gap-toolbar">
      {origin && (
        <Button id={`${id}-share-origin`} variant="link" size="sm" type="button"
          onClick={() => sharing.select(origin.sourceConversationId, origin.sourceCommentId)}>
          {t(origin.sourceConversationId === null ? 'sharing.originTicket' : 'sharing.originNamed')}
        </Button>
      )}
      {details?.files.map((file) => (
        <a key={file.fileId} id={`${id}-shared-file-${file.fileId}`} className="break-all text-sm underline"
          href={`/api/conversation-files/${file.fileId}`} download={file.fileName}>
          {file.fileName}
        </a>
      ))}
      {canShare && (
        <Button id={`${id}-share`} variant="ghost" size="sm" type="button"
          onClick={() => sharing.open({ commentId, conversationId })}>
          {t('sharing.action')}
        </Button>
      )}
    </div>
  );
}
